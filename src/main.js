'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Load .env.local (and .env) before any module reads process.env. Supports KEY=value, KEY="value with
// spaces", comments starting with #, and skips blank lines. Existing env vars win; this never
// overwrites what the shell already set.
for (const file of ['.env.local', '.env']) {
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!match || line.trimStart().startsWith('#')) continue;
      const [, key, rawValue] = match;
      const value = rawValue.replace(/^(['"])(.*)\1$/, '$2'); // strip paired quotes
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {}
}

const {
  app, BrowserWindow, WebContentsView, Menu, Notification, clipboard, dialog, ipcMain, nativeImage, net, safeStorage, session, shell,
} = require('electron');

// The app icon as a runtime image. electron-builder embeds build/icon.* into the installer, but that
// only sets the Finder/exe icon — the running app's dock / taskbar / alt-tab icon is the Electron
// default unless set here, and in dev there's no packaged icon at all. build/ isn't bundled (files is
// src/** + package.json), so build-icon.js writes this copy into src/ alongside it.
const APP_ICON = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
const { randomUUID, randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const os = require('node:os');
const { normalizeConfig, validateConfig, createPool, fetchRemoteProxyList, proxyRule, proxyLabel, proxyKey, parseProxy, parseProxyList, serializeProxyLine, countAuthChallenge, toURL } = require('./proxy');
const { checkProxies: checkProxyReputations } = require('./reputation');
const { createOrderStatusStore } = require('./orderStatus');
const { checkAll: checkAllAccounts } = require('./accountHealth');
const { isAccountSite, lockReason } = require('./locked-page');
const { requestVia } = require('./request');
const { clockSkewFrom } = require('./clock');
const { pathToFileURL } = require('node:url');
const { ACTIONS, DEFAULT_BY_ID, resolveAccelerators } = require('./shortcuts');
const { buildSeatMatchScript } = require('./seat-match-script');
const { orderEvent, pageEvent, sameEvent, orderForPage, PAGE_EVENT_SCRIPT } = require('./event-match');
const { newPrices, addFacets, addStandard, STANDARD_PRICE_READER, buildSeatPriceScript } = require('./seat-prices');
const { buildRecorderScript } = require('./recorder-script');
const { buildReplayerScript } = require('./replayer-script');
const playbooksStore = require('./playbooks');
const { createLicenseClient } = require('./license/license');
const { createTelemetryClient, instrumentIpc } = require('./license/telemetry');
const { withoutSecrets, mergeImported, decodeTextFile, parseProfilesCSV, buildProfile, publicProfile, planAssignments, buildAutofillScript, buildSubmitScript, buildInputStepScript, buildCardDigitsScript, chooseShownCard, profilesToCSV } = require('./profiles');
const { resolveForTab: resolveWithProfile } = require('./resolvers');
// Every lookup of a code or password goes through here, so the Settings key applies to all of them.
const resolveForTab = (profile, ...rest) => resolveWithProfile(withSharedOTPKey(profile), ...rest);

// Before any handler is registered, so every one is covered.
instrumentIpc(ipcMain, () => telemetryClient);
const { parseSheetURL, csvExportURL, viewURL, isSheetsURL, sheetListURL, parseSheetList } = require('./sheets');
const sync = require('./sync');
const portal = require('./portal');
const discovery = require('./discovery');
const { execFile, execFileSync } = require('node:child_process');

// Scrub the automation tells out of the UA and client hints before any session is created. Electron's
// default UA is "...TabSolo/1.3.10 Chrome/<ver> Electron/45.0.0 Safari/537.36", which every anti-bot
// stack (Cloudflare, DataDome, Akamai, PerimeterX) treats as a bot. Replace it with the matching stock
// Chrome UA built from Electron's bundled Chromium version so the UA, Sec-CH-UA brands, and the JS
// feature set that pages actually see all agree.
const CHROME_FULL_VERSION = process.versions.chrome;
const CHROME_MAJOR_VERSION = CHROME_FULL_VERSION.split('.')[0];
const UA_OS_TOKEN = process.platform === 'darwin'
  ? 'Macintosh; Intel Mac OS X 10_15_7'
  : process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : 'X11; Linux x86_64';
const CLEAN_USER_AGENT = `Mozilla/5.0 (${UA_OS_TOKEN}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_FULL_VERSION} Safari/537.36`;
// Chromium's GREASE brand for this major version (embedder_support/user_agent_utils.cc), plus Chromium
// and Google Chrome: the list real Chrome (and Jancy) sends. The debugger's user-agent override
// (pushPageUA) makes every page, its workers and its iframes report this same list, so these headers,
// navigator.userAgentData and the workers all agree.
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_BRAND = `Not${GREASE_CHARS[CHROME_MAJOR_VERSION % 11]}A${GREASE_CHARS[(Number(CHROME_MAJOR_VERSION) + 1) % 11]}Brand`;
const GREASE_VERSION = ['8', '99', '24'][CHROME_MAJOR_VERSION % 3];
const CH_BRANDS = [[GREASE_BRAND, GREASE_VERSION], ['Chromium', CHROME_MAJOR_VERSION], ['Google Chrome', CHROME_MAJOR_VERSION]];
const CH_FULL_BRANDS = [[GREASE_BRAND, `${GREASE_VERSION}.0.0.0`], ['Chromium', CHROME_FULL_VERSION], ['Google Chrome', CHROME_FULL_VERSION]];
const chHeader = (list) => list.map(([brand, version]) => `"${brand}";v="${version}"`).join(', ');
const CH_UA_BRANDS = chHeader(CH_BRANDS);
const CH_UA_FULL = chHeader(CH_FULL_BRANDS);
const CH_UA_PLATFORM = process.platform === 'darwin' ? '"macOS"' : process.platform === 'win32' ? '"Windows"' : '"Linux"';
app.userAgentFallback = CLEAN_USER_AGENT;
// Every tab reads as US English whatever this computer is set to. Electron has no native way to set
// navigator.languages (--lang and setUserAgent's languages only reach the UI and the header), so the
// debugger overrides it in each page, iframe and worker (prepareFrameTarget), and the header agrees.
const PAGE_LANGUAGES = 'en-US,en';
const LANGUAGE_HEADER = 'en-US,en;q=0.9'; // PAGE_LANGUAGES as Chromium writes it in Accept-Language
app.commandLine.appendSwitch('lang', 'en-US'); // before app.ready
// A frame of another site keeps one storage area whatever page it sits in (as Chrome before 115):
// reportChromeStorage names storage by address alone and would not reach such a frame otherwise. Before app.ready.
app.commandLine.appendSwitch('disable-features', 'ThirdPartyStoragePartitioning');
// Block Chromium's silent NTLM/Negotiate response on Windows — an unrestricted allowlist by default
// means an AD-joined machine would send DOMAIN\user credentials to any intranet host that asks.
// Must be set before app.ready.
const { windowsAuthSwitches } = require('./platform-session');
for (const [key, value] of windowsAuthSwitches(process.platform)) {
  app.commandLine.appendSwitch(key, value);
}
const STEALTH_PRELOAD = path.join(__dirname, 'stealth-preload.js');

// Stable per-session fingerprint seed. Same partition → same seed (so every tab under one profile
// hashes to the same canvas), different partition → different seed.
// FNV-1a 32-bit over the partition string, formatted as hex.
function partitionSeed(partition) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < partition.length; i++) {
    hash ^= partition.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

// Rewrites the TabSolo/Electron tokens out of request headers for a session. Electron sends no
// Sec-CH-UA client hints on navigations (only on fetches), and a Chrome UA without them is a one-line
// bot check, so the three low-entropy hints Chrome sends on every https request are added here, first
// in the header list like Chrome orders them. Idempotent: each session is patched once; later calls for the same session are no-ops.
// Every request waits on this process for the callback, so it was measured (2026-12-06) whether the debugger's
// user-agent override makes it redundant: it does not. With the override Chromium adds the three hints itself to
// a document's images, scripts and fetches (Chrome brand included), but still none to navigations or to anything
// a worker requests, and webRequest's `types` filter can't skip just images (it rejects 'other', which covers
// service-worker scripts and prefetches). So it stays on every request; keep this process's event loop light instead.
// Also installs a default-deny permission handler so sites can't silently get mic/camera/geolocation
// — Electron's default-allow leaks mic/camera device labels (incl. "iPhone Microphone"), identifies
// the user's hardware, and shows up as "Audio/Video Permissions: Granted Permanently" on fingerprint
// checks. Stock Chrome prompts for every one of these, so denying matches a fresh profile.
const stealthedSessions = new WeakSet();
function stealthifySession(ses) {
  if (!ses || stealthedSessions.has(ses)) return;
  stealthedSessions.add(ses);
  try { ses.setUserAgent(CLEAN_USER_AGENT, PAGE_LANGUAGES); } catch {}
  // A saved session keeps its logins for next time, including the ones held in a cookie with no expiry date.
  if (ses.isPersistent()) ses.cookies.on('changed', (_event, cookie, _cause, removed) => { if (!removed && cookie.session) keepLoginsSoon(ses); });
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.url.startsWith('https://')
      ? { 'sec-ch-ua': CH_UA_BRANDS, 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': CH_UA_PLATFORM }
      : {};
    // The debugger's US English makes the page write Accept-Language itself, in front. Chrome's network
    // layer writes it straight after Accept-Encoding, so it is moved there (owner approved 2026-12-19).
    // One a script set to something else stays where the script put it, as in Chrome.
    let early = null;
    let encoded = false;
    for (const [key, value] of Object.entries(details.requestHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'user-agent') headers[key] = CLEAN_USER_AGENT;
      else if (lower === 'sec-ch-ua-full-version-list') headers[key] = CH_UA_FULL;
      else if (lower === 'accept-language' && value === LANGUAGE_HEADER && !encoded) early = key;
      else if (!lower.startsWith('sec-ch-ua')) headers[key] = value;
      if (lower === 'accept-encoding') {
        encoded = true;
        if (early) headers[early] = LANGUAGE_HEADER;
      }
    }
    if (early && !encoded) headers[early] = LANGUAGE_HEADER; // no Accept-Encoding to follow: last
    callback({ requestHeaders: headers });
  });
  // What a new Chrome profile would ask about is refused; what Chrome allows by itself (background sync,
  // clipboard writing, sensors) is allowed. The names are the ones the engine asks with (traced 2026-12-13).
  // speaker-selection refused keeps speaker names out of enumerateDevices(), as in Chrome.
  const PRIVACY_DENIED = new Set([
    'media', 'mediaKeySystem', 'geolocation', 'notifications', 'midi', 'midiSysex',
    'serial', 'hid', 'usb', 'bluetooth', 'display-capture', 'camera', 'microphone',
    'ambient-light-sensor', 'accelerometer', 'gyroscope', 'magnetometer',
    'window-placement', 'window-management', 'local-fonts', 'idle-detection',
    'persistent-storage', 'speaker-selection', 'clipboard-read', 'periodic-background-sync',
    'captured-surface-control', 'local-network-access', 'local-network', 'loopback-network',
  ]);
  try {
    ses.setPermissionRequestHandler((_wc, permission, callback) => callback(!PRIVACY_DENIED.has(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => !PRIVACY_DENIED.has(permission));
    if (typeof ses.setDevicePermissionHandler === 'function') ses.setDevicePermissionHandler(() => false);
  } catch {}
}

const SHARED_PARTITION = 'persist:shared';
// A dedicated persistent session for Google Sheets import tabs: Google sign-in survives restarts and
// stays separate from the user's browsing sessions. Never routed through a proxy.
const SHEETS_PARTITION = 'persist:google-sheets';
const MAX_PROXY_AUTH_ATTEMPTS = 2;
const TIMER_PRESETS = [1, 2, 5, 10, 15, 30, 60];
const TAB_COLORS = [
  // Deep shades: a 10-pixel dot in a pastel disappears against the light theme.
  ['Red', '#c92a2a'], ['Orange', '#d9480f'], ['Amber', '#e67700'], ['Yellow', '#f08c00'], ['Lime', '#5c940d'],
  ['Green', '#2b8a3e'], ['Teal', '#087f5b'], ['Cyan', '#0b7285'], ['Sky', '#1971c2'], ['Blue', '#1864ab'],
  ['Indigo', '#364fc7'], ['Violet', '#5f3dc4'], ['Purple', '#862e9c'], ['Pink', '#a61e4d'], ['Rose', '#c2255c'],
  ['Brown', '#6b3f1a'], ['Olive', '#5c7a1e'], ['Slate', '#343a40'], ['Silver', '#868e96'], ['Black', '#111111'],
].map(([name, hex]) => ({ name, hex }));

let win = null;
const orderNotes = new Map(); // the order notes, by the name the UI gave each: small frameless windows over the page that it opens and fills in, one per order on screen
const ORDER_NOTE_WIDTH = 300;
let overlayOpen = false;
let config = loadConfig();
let mode = 'launcher'; // 'launcher' | 'browser'
let insets = { top: 0, right: 0, bottom: 0, left: 0 };

// Browser session state; reset by startSession().
let pool = null;
let sharedProxy = null;
let tabs = [];
// Tab groups: lightweight visual grouping of tabs by { id, name, color, collapsed }. Tabs carry a
// `groupId` that points here; the renderer draws group members contiguous in the strip, prefixed
// by a colored chip. Groups are a renderer-side organization concept — no session or proxy change
// is implied by grouping.
let groups = []; // { id, name, color, collapsed }
let selectedId = null;
let nextSlot = 1;

// Profiles outlive sessions; loaded at startup.
let profiles = [];
// Per-run network state of each profile's session (profile id -> { partition, proxy, region, ready }).
const profileSessions = new Map();

// ---------- Automatiq Sync credentials ----------

// Each user enters their own Company ID + API token in Settings; the token is encrypted with the OS
// keychain and never sent to the window. SEATSCOUTS_COMPANY_ID / SEATSCOUTS_API_TOKEN (e.g. from
// .env.local) are a development fallback — .env.local is not packaged into release builds.
// ---------- SMS codes: one TextChest API key for every account (Settings) ----------
//
// An account then only needs its SMS Number (typed in, or the "SMS Number" column of the CSV / Google
// Sheet). A key saved on the account itself still wins.
let sharedTextChestKey = '';

async function loadTextChestKey() {
  try {
    const stored = JSON.parse(fs.readFileSync(dataPath('textchest.json'), 'utf8'));
    sharedTextChestKey = stored.key ? (await safeStorage.decryptStringAsync(Buffer.from(stored.key, 'base64'))).result : '';
  } catch {
    sharedTextChestKey = '';
  }
}

/** Body: { key } to save, { clear: true } to remove. */
async function saveTextChestKey(input) {
  if (input?.clear) sharedTextChestKey = '';
  else if (typeof input?.key === 'string' && input.key.trim()) sharedTextChestKey = input.key.trim();
  else return { hasKey: Boolean(sharedTextChestKey), error: 'Paste your TextChest API key first.' };
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    return { hasKey: Boolean(sharedTextChestKey), warning: 'Your system keychain is unavailable, so the key is kept only until TabSolo quits.' };
  }
  writeData('textchest.json', { key: sharedTextChestKey ? (await safeStorage.encryptStringAsync(sharedTextChestKey)).toString('base64') : '' });
  return { hasKey: Boolean(sharedTextChestKey) };
}

/** The profile as the code lookups should see it: with the Settings key when it has a number but no key of its own. */
function withSharedOTPKey(profile) {
  return profile && !profile.textChestKey && sharedTextChestKey && profile.smsNumber
    ? { ...profile, textChestKey: sharedTextChestKey } : profile;
}

let syncCredentials = null; // { companyId, apiToken } from Settings

async function loadSyncCredentials() {
  try {
    const stored = JSON.parse(fs.readFileSync(dataPath('sync.json'), 'utf8'));
    const apiToken = stored.token
      ? (await safeStorage.decryptStringAsync(Buffer.from(stored.token, 'base64'))).result
      : '';
    syncCredentials = { companyId: String(stored.companyId ?? ''), apiToken };
  } catch {
    syncCredentials = null;
  }
}

function activeSyncCredentials() {
  if (syncCredentials?.companyId && syncCredentials?.apiToken) return { ...syncCredentials, source: 'settings' };
  const companyId = process.env.SEATSCOUTS_COMPANY_ID;
  const apiToken = process.env.SEATSCOUTS_API_TOKEN;
  if (companyId && apiToken) return { companyId, apiToken, source: 'env' };
  return null;
}

function syncSettingsInfo() {
  const active = activeSyncCredentials();
  return {
    companyId: syncCredentials?.companyId ?? '',
    hasToken: Boolean(syncCredentials?.apiToken),
    source: active?.source ?? 'none',
  };
}

async function saveSyncCredentials(input) {
  const companyId = String(input?.companyId ?? '').trim();
  if (companyId && !/^\d{1,12}$/.test(companyId)) return { error: 'Company ID should be a number (Sync → Settings).' };
  let apiToken = syncCredentials?.apiToken ?? '';
  if (input?.clearToken) apiToken = '';
  if (typeof input?.apiToken === 'string' && input.apiToken.trim()) apiToken = input.apiToken.trim();
  syncCredentials = { companyId, apiToken };
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    writeData('sync.json', { companyId });
    return { ...syncSettingsInfo(), warning: 'Your system keychain is unavailable, so the API token is kept only until TabSolo quits.' };
  }
  writeData('sync.json', {
    companyId,
    token: apiToken ? (await safeStorage.encryptStringAsync(apiToken)).toString('base64') : '',
  });
  return syncSettingsInfo();
}

// ---------- Scraper portal (optional) ----------
//
// Our own portal knows things about an order that Automatiq does not say: the event's Ticketmaster
// page, issue flags and the accounts that bought tickets to it. Its address and key are typed in
// Settings; the key is encrypted like the Sync token and never sent to the window.
let portalSettings = { url: '', key: '' };

async function loadPortalSettings() {
  try {
    const stored = JSON.parse(fs.readFileSync(dataPath('portal.json'), 'utf8'));
    portalSettings = {
      url: String(stored.url ?? ''),
      key: stored.key ? (await safeStorage.decryptStringAsync(Buffer.from(stored.key, 'base64'))).result : '',
    };
  } catch {
    portalSettings = { url: '', key: '' };
  }
}

const portalInfo = () => ({ url: portalSettings.url, hasKey: Boolean(portalSettings.key) });
const portalReady = () => Boolean(portalSettings.url && portalSettings.key);

/** Body: { url, key } to save (a blank key keeps the saved one), { clear: true } to disconnect. */
async function savePortalSettings(input) {
  if (input?.clear) {
    portalSettings = { url: '', key: '' };
  } else {
    const url = portal.portalBase(input?.url);
    if (!url) return { ...portalInfo(), error: 'That is not a web address. Type it like https://portal.example.com or http://203.0.113.5:3000' };
    // A saved key belongs to the address it was saved with: it is never sent to a different one.
    portalSettings = { url, key: String(input?.key ?? '').trim() || (url === portalSettings.url ? portalSettings.key : '') };
  }
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    writeData('portal.json', { url: portalSettings.url });
    return { ...portalInfo(), warning: 'Your system keychain is unavailable, so the portal key is kept only until TabSolo quits.' };
  }
  writeData('portal.json', {
    url: portalSettings.url,
    key: portalSettings.key ? (await safeStorage.encryptStringAsync(portalSettings.key)).toString('base64') : '',
  });
  return portalInfo();
}
// Shown after saving or testing an http:// portal that is not on this computer. It is allowed (many
// teams reach their server by number), but never silently.
const portalWarning = () => (portal.portalInClear(portalSettings.url)
  ? 'This address is not encrypted (http): the key and customer details can be read on the way. Use an https:// address when the portal has one.'
  : undefined);

const netFetch = (url, options) => net.fetch(url, options);
const syncBaseURL = () => process.env.TABSOLO_SYNC_URL || sync.SYNC_BASE_URL;

// ---------- Ticketmaster Discovery (optional) ----------
//
// With a Discovery API key, an order opens on its event page instead of a search page where the rep
// picks the night. The key is typed in Settings → Orders and encrypted like the portal key;
// DISCOVERY_API in .env.local is the development fallback.
let discoveryKey = '';

async function loadDiscoveryKey() {
  try {
    const stored = JSON.parse(fs.readFileSync(dataPath('discovery.json'), 'utf8'));
    discoveryKey = stored.key ? (await safeStorage.decryptStringAsync(Buffer.from(stored.key, 'base64'))).result : '';
  } catch {
    discoveryKey = '';
  }
}
const activeDiscoveryKey = () => discoveryKey || process.env.DISCOVERY_API || '';
const discoveryInfo = () => ({ hasKey: Boolean(discoveryKey), source: discoveryKey ? 'settings' : process.env.DISCOVERY_API ? 'env' : 'none' });

/** Body: { key } to save, { clear: true } to forget it. */
async function saveDiscoveryKey(input) {
  if (input?.clear) discoveryKey = '';
  else if (typeof input?.key === 'string' && input.key.trim()) discoveryKey = input.key.trim();
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    writeData('discovery.json', {});
    return { ...discoveryInfo(), warning: 'Your system keychain is unavailable, so the key is kept only until TabSolo quits.' };
  }
  writeData('discovery.json', { key: discoveryKey ? (await safeStorage.encryptStringAsync(discoveryKey)).toString('base64') : '' });
  return discoveryInfo();
}

const eventPageCache = new Map(); // order id → event page URL, or null when Discovery had no single answer
/**
 * The page to open for an order: a page the order already names, else the one Discovery finds for
 * its name, date and venue, else the Ticketmaster search. Looked up once per order.
 */
async function eventPageURL(event) {
  const search = sync.eventSearchURL(event);
  if (!search || !search.startsWith('https://www.ticketmaster.com/search?')) return search; // a known page, or no name to search
  const key = activeDiscoveryKey();
  if (!key) return search;
  const id = String(event.orderId ?? '');
  const lookup = () => discovery.findEventURL(netFetch, key, event).then((found) => found?.url ?? null, (error) => { notify(`Event lookup failed: ${error.message}`); return null; });
  if (!id) return (await lookup()) ?? search;
  if (!eventPageCache.has(id)) {
    // The lookup itself is kept while it runs, so the orders round every ten seconds doesn't ask twice.
    // A page found redraws the open notes and the Orders page, where Search event becomes Open event.
    eventPageCache.set(id, lookup().then((url) => { eventPageCache.set(id, url); if (url) win?.webContents.send('portal-facts'); return url; }));
  }
  return (await eventPageCache.get(id)) ?? search;
}

/**
 * The side panel's order: Automatiq's own record (with customer and transfers) and the portal's
 * additions, asked for together so the panel waits for the slower one, not both in turn.
 * Returns { order } or { error }.
 */
async function orderDetail(id) {
  const detail = await sync.fetchOrderDetail(netFetch, activeSyncCredentials(), id, syncBaseURL());
  if (detail.order) addPortalLinks([detail.order]);
  return detail.order && portalProblem ? { ...detail, portalError: portalProblem } : detail;
}

// Orders always come from Automatiq. The portal only adds what it knows (the event's Ticketmaster
// page, an issue flag, the accounts holding tickets) and is never waited for: its last answer is
// added at once, and it is asked again alongside, so a slow or missing portal never slows orders.
const portalFacts = new Map(); // Automatiq order id -> what the portal last said (null: nothing)
let portalProblem = null;
let portalAsking = false;

function addPortalLinks(orders) {
  for (const order of orders) {
    portal.addPortalFacts(order, portalFacts.get(String(order.id)));
    // The event's own page, looked up once per order when neither Automatiq nor the portal gives it:
    // the note then offers Open event and the link, and a search only when nothing was found.
    if (!/^https?:\/\//i.test(order.event_url ?? '') && order.event_name) {
      const found = eventPageCache.get(String(order.order_id ?? order.id));
      if (typeof found === 'string') order.event_url = found;
      else if (found === undefined) eventPageURL(orderToEvent(order)).catch(() => {});
    }
  }
  askPortal(orders.map((order) => order.id));
}

async function askPortal(ids) {
  if (!portalReady() || portalAsking || ids.length === 0) return;
  portalAsking = true;
  try {
    const known = await portal.fetchPortalOrders(netFetch, portalSettings, ids);
    portalProblem = known.error ?? null;
    if (known.error) return;
    let changed = false;
    for (const id of ids) {
      const facts = known.orders[id] ?? null;
      if (JSON.stringify(facts) !== JSON.stringify(portalFacts.get(String(id)) ?? null)) changed = true;
      portalFacts.set(String(id), facts);
    }
    // New links: the live page gets them on its next round now, and the window redraws what is open.
    if (changed) {
      if (liveOrdersTimer) pollLiveOrders();
      win?.webContents.send('portal-facts');
    }
  } finally {
    portalAsking = false;
  }
}

// Local order-status store (new / working / handled). The listSyncOrders response annotates each
// order with its locally-tracked status so the renderer can colour and filter them.
let orderStatusStore = null;
function ensureOrderStatusStore() {
  if (!orderStatusStore) orderStatusStore = createOrderStatusStore(dataPath('order-status.json'));
  return orderStatusStore;
}

async function listSyncOrders(params) {
  const result = await sync.fetchOrders(netFetch, activeSyncCredentials(), params, syncBaseURL());
  if (Array.isArray(result?.orders)) {
    const store = ensureOrderStatusStore();
    for (const order of result.orders) Object.assign(order, { localStatus: store.get(order.id), localTimes: store.times(order.id) });
    const midnight = new Date().setHours(0, 0, 0, 0);
    result.buyTimes = store.buyTimes(midnight); // today's average, for the Orders page header
    addPortalLinks(result.orders);
  }
  return result;
}

function markOrderStatus(id, status) {
  const store = ensureOrderStatusStore();
  store.set(id, status);
  win?.webContents.send('order-status-changed', { id, status, times: store.times(id) });
  return { ok: true };
}

// Order field names from the Automatiq API (snake_case) → the shape eventSearchURL/Note expects
// (camelCase). Having the mapping here keeps the watcher payload interchangeable with what the UI's
// Search button sends in via the `searchEvent` command.
function orderToEvent(order) {
  return {
    eventName: order.event_name,
    occursAt: order.occurs_at,
    venueName: order.venue_name,
    city: order.city,
    section: order.section,
    row: order.row,
    quantity: order.quantity,
    lowSeat: order.low_seat,
    highSeat: order.high_seat,
    orderId: order.order_id ?? order.id,
    marketplace: order.marketplace,
    // Pass through any direct URL Automatiq provided — eventSearchURL prefers it over the TM search
    // fallback, so orders with real event URLs skip the search detour entirely.
    event_url: order.event_url ?? null,
    primary_marketplace_url: order.primary_marketplace_url ?? null,
    ticket_url: order.ticket_url ?? null,
    profileId: null, // the Search action asks for a profile; auto-open leaves it unassigned on purpose
  };
}

// ---------- Order watcher ----------
//
// Polls Automatiq for newly invoiced orders and opens a search tab for each one, re-using the same
// path as the Orders panel's manual Search button. The order record is cached on the tab so the
// Ticketmaster seat-matcher script can read it when that event's actual page later loads.

const tabOrderPayload = new WeakMap(); // tab -> order record (for seat-match injection)
/** The Automatiq order a tab is working on, for the side panel: the watcher keeps the record itself, Search keeps it under `order`. */
const orderOnTab = (tab) => {
  const payload = tabOrderPayload.get(tab);
  return payload?.order ?? (payload?.order_id ? payload : null);
};

/** Auto-open: a tab on the new invoiced order's event page (a Ticketmaster search when the page isn't known). */
async function openOrderTab(order) {
  const event = orderToEvent(order);
  const url = await eventPageURL(event);
  if (!url || mode !== 'browser') return;
  const tab = createTab({ url, profileId: accountForTab() });
  setNote(tab, sync.eventSearchNote(event));
  tabOrderPayload.set(tab, order);
  ensureOrderStatusStore().touch(order.id);
  notify(`Auto-opened Order #${event.orderId}: ${event.eventName}.`);
}

// ---------- Live Orders page ----------
//
// With "Show the Orders tab" on, the orders that need someone are asked for every few seconds here,
// not in the window, whose timers slow down when it is in the background. Every answer goes straight
// to the window, and an order not seen before raises the alarm.

const LIVE_ORDERS = { status: 'invoiced,pending,problem', limit: 10, page: 1, orderBy: 'created_at', direction: 'desc' };
// shortcut: everyone on one Automatiq token polls on their own (6 requests a minute each, of the
// token's 100, which the portal also spends). Past about eight people on one token, serve this list from the portal instead.
const LIVE_ORDERS_MS = 10000;
let liveOrdersTimer = null;
let liveOrdersBusy = false;
let liveOrdersWait = 0; // after a failure: no new request before this time
let liveOrdersSeen = null; // ids already announced; null until the first answer, which announces nothing

async function pollLiveOrders() {
  if (liveOrdersBusy || !win || Date.now() < liveOrdersWait) return;
  liveOrdersBusy = true;
  try {
    const result = await listSyncOrders(LIVE_ORDERS);
    if (!liveOrdersTimer) return; // turned off while the request was out
    // A failure is tried again soon; a full rate limit waits out Automatiq's minute.
    liveOrdersWait = result.error ? Date.now() + (result.status === 429 ? 60000 : 10000) : 0;
    const fresh = (result.orders ?? []).filter((order) => liveOrdersSeen && !liveOrdersSeen.has(String(order.id)));
    if (result.orders) liveOrdersSeen = new Set([...(liveOrdersSeen ?? []), ...result.orders.map((order) => String(order.id))]);
    if (settings.autoOpenOrders) for (const order of [...fresh].reverse()) if (order.status === 'invoiced') openOrderTab(order);
    if (!settings.ordersPage) return; // polling only for auto-open: no page, no alarm
    win?.webContents.send('orders-live', { ...result, fresh: fresh.map((order) => order.id) });
    if (fresh.length) {
      orderAlert(
        fresh.length === 1 ? `New order #${fresh[0].order_id}` : `${fresh.length} new orders`,
        fresh.slice(0, 3).map((order) => [order.event_name, order.section && `Sec ${order.section}`, order.quantity && `Qty ${order.quantity}`].filter(Boolean).join(' · ')).join('\n'),
      );
    }
  } catch {
    liveOrdersWait = Date.now() + 10000;
  } finally {
    liveOrdersBusy = false;
  }
}

/** The system notification for a new order. Clicking it brings TabSolo forward on the Orders page. */
function orderAlert(title, body) {
  if (!Notification.isSupported()) return;
  // The window sounds the alarm (so its Settings switch works); the notice stays up where the system allows.
  const alert = new Notification({ title, body, silent: true, urgency: 'critical', timeoutType: 'never' });
  alert.on('click', () => { win?.show(); win?.webContents.send('open-orders'); });
  alert.show();
}
// What the seat finder found on the tab in front, for the order panel ("Sec 208 · Row 10 marked").
// Read once a second from the finder's own world.
let seatStatusSent = 'null';
let seatStatusReading = false;
setInterval(async () => {
  if (!win || seatStatusReading) return;
  const contents = selectedTab()?.view?.webContents;
  let status = null;
  if (contents && !contents.isDestroyed() && TICKETMASTER_EVENT.test(contents.getURL())) {
    seatStatusReading = true;
    status = await inSeatWorld(contents, 'window.__fleetSeatStatus ?? null');
    seatStatusReading = false;
  }
  const key = JSON.stringify(status);
  if (key !== seatStatusSent) { seatStatusSent = key; win?.webContents.send('seat-status', status); }
}, 1000);

ipcMain.on('order:pin', (_event, orders) => {
  pinnedSeatOrders = Array.isArray(orders) ? orders.filter((order) => order && typeof order === 'object') : [];
  for (const tab of tabs) maybeInjectSeatMatcher(tab, tab.view?.webContents.getURL());
});
ipcMain.on('orders:test-alarm', () => orderAlert('TabSolo order alarm', 'This is how a new order is announced.'));

function startLiveOrders() {
  if (liveOrdersTimer) return;
  liveOrdersTimer = setInterval(pollLiveOrders, LIVE_ORDERS_MS);
  pollLiveOrders();
}

function stopLiveOrders() {
  clearInterval(liveOrdersTimer);
  liveOrdersTimer = null;
  liveOrdersSeen = null;
}

// ---------- Config & snippets ----------

function dataPath(name) {
  return path.join(app.getPath('userData'), name);
}

function loadConfig() {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(dataPath('config.json'), 'utf8')));
  } catch {
    return normalizeConfig();
  }
}

function writeData(name, value) {
  // Atomic: a crash mid-write used to leave a truncated settings/session file, which the next
  // launch silently replaced with defaults — rebindings, sync credentials, snippets and the
  // tab-restore prompt were all lost that way.
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  const target = dataPath(name);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, target);
}

/** Quick-fill snippets; values are encrypted with the OS keychain (macOS Keychain / Windows DPAPI) when available. */
async function loadSnippets() {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(dataPath('snippets.json'), 'utf8'));
  } catch {
    return [];
  }
  const list = [];
  for (const snippet of stored) {
    try {
      const value = snippet.encrypted
        ? (await safeStorage.decryptStringAsync(Buffer.from(snippet.encrypted, 'base64'))).result
        : (snippet.value ?? '');
      list.push({ id: snippet.id, label: snippet.label, secret: Boolean(snippet.secret), value });
    } catch {
      // Unreadable on this machine (e.g. copied from another computer); drop it.
    }
  }
  return list;
}

async function saveSnippets(list) {
  const canEncrypt = await safeStorage.isAsyncEncryptionAvailable();
  const stored = [];
  for (const snippet of list) {
    const value = String(snippet.value ?? '');
    stored.push({
      id: snippet.id || randomUUID(),
      label: String(snippet.label ?? '').slice(0, 60),
      secret: Boolean(snippet.secret),
      // Without encryption a secret snippet's value isn't written to disk at all.
      ...(canEncrypt
        ? { encrypted: (await safeStorage.encryptStringAsync(value)).toString('base64') }
        : { value: snippet.secret ? '' : value }),
    });
  }
  writeData('snippets.json', stored);
}

/**
 * Profiles hold card numbers and passwords, so they are stored only encrypted with the OS keychain. If
 * encryption is unavailable, the profiles are saved without their secrets (see withoutSecrets), which stay
 * in memory for this run.
 */
// Set when the file was there but could not be decoded (keychain locked, corrupt blob, …).
// Blocks writeProfiles from overwriting the on-disk file with an empty list.
let profilesReadError = null;

async function loadProfiles() {
  let raw;
  try {
    raw = fs.readFileSync(dataPath('profiles.json'), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') { profiles = []; return; }
    profilesReadError = err;
    notify('Could not read saved profiles. TabSolo will keep the file as-is until the next successful read. Restart or unlock the OS keychain to retry.');
    return;
  }
  try {
    const stored = JSON.parse(raw);
    profiles = stored.encrypted
      ? JSON.parse((await safeStorage.decryptStringAsync(Buffer.from(stored.encrypted, 'base64'))).result)
      : (stored.profiles ?? []);
    profilesReadError = null;
    // Proxies once imported from the sheet's Proxy columns aren't used (the start-screen pool is): drop them.
    if (profiles.some((p) => 'proxy' in p || 'extraProxies' in p || 'proxyIndex' in p)) {
      profiles = profiles.map(({ proxy: _proxy, extraProxies: _backups, proxyIndex: _index, ...rest }) => rest);
      saveProfiles();
    }
  } catch (err) {
    profilesReadError = err;
    notify('Saved profiles could not be decrypted — keychain may be locked. The file is kept untouched; unlock and restart to recover.');
  }
}

// Saves run one after another, each writing the profiles as they are when it starts: encryption is
// async, so overlapping saves could otherwise finish out of order and an older one overwrite a newer one.
let profileSaves = Promise.resolve();

function saveProfiles() {
  profileSaves = profileSaves.then(writeProfiles, writeProfiles);
  return profileSaves;
}

async function writeProfiles() {
  // Refuse to overwrite if the last read failed — otherwise a decrypt failure would silently
  // persist an empty profiles list and permanently lose cards, passwords and account logins.
  if (profilesReadError) return;
  if (await safeStorage.isAsyncEncryptionAvailable()) {
    const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(profiles));
    writeData('profiles.json', { encrypted: encrypted.toString('base64') });
  } else {
    writeData('profiles.json', { profiles: profiles.map(withoutSecrets) });
    if (!writeProfiles.warned) {
      writeProfiles.warned = true;
      notify("Your system keychain is unavailable, so cards, passwords and proxy passwords are kept only until TabSolo quits. Re-import your profiles after restarting.");
    }
  }
  win?.webContents.send('profiles-changed');
  if (settings) ensureActiveGroup();
}

/**
 * Adds imported profiles, updating ones that already exist. A profile is identified by its group and
 * name, so two groups (sheets) can each have an "OS 1.1"; an older copy saved without a group is
 * updated in place rather than duplicated.
 */
function mergeProfiles(imported) {
  const merged = mergeImported(profiles, imported);
  profiles = merged.profiles;
  return merged.notes;
}

async function importProfilesText(text, options = {}) {
  const { profiles: imported, errors, recognised = {}, ignored = [] } = parseProfilesCSV(text, options);
  const notes = mergeProfiles(imported);
  if (imported.length > 0) await saveProfiles();
  return {
    imported: imported.length, total: profiles.length, notes,
    errors: errors.slice(0, 20),
    recognised: Object.entries(recognised).map(([header, field]) => `${header} → ${field}`),
    ignored,
  };
}

async function importProfilesFile() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Import profiles',
    properties: ['openFile'],
    filters: [{ name: 'Profiles (CSV)', extensions: ['csv', 'tsv', 'txt'] }],
  });
  if (canceled || !filePaths[0]) return null;
  return importProfilesText(decodeTextFile(await fs.promises.readFile(filePaths[0])));
}


/** Creates or updates a profile from the editor; returns `{ errors }` or `{ errors: [], id }`. */
const PROFILE_FIELDS = [
  'profile', 'group', 'site', 'name', 'email', 'phone', 'smsNumber', 'address1', 'address2', 'city', 'state',
  'zip', 'country', 'url', 'dob', 'buyer', 'notes', 'favorite',
];

async function saveProfileFromEditor(input) {
  const existing = input?.id ? findProfile(input.id) : null;
  if (input?.id && !existing) return { errors: ['That profile no longer exists.'] };
  // A partial update (e.g. starring a profile) keeps every field and card it doesn't mention.
  if (existing) {
    input = {
      ...Object.fromEntries(PROFILE_FIELDS.map((key) => [key, existing[key]])),
      keepCards: existing.cards.map((_, index) => index),
      ...input,
    };
  }
  const { profile, errors } = buildProfile(input ?? {}, existing);
  // Names are unique within a group (as on import), so two groups can each have an "OS 1.1".
  const profileKey = (p) => `${String(p.group ?? '').toLowerCase()}\u0000${p.profile.toLowerCase()}`;
  if (profiles.some((p) => p.id !== profile.id && profileKey(p) === profileKey(profile))) {
    errors.push(`${groupName(profile.group ?? '')} already has a profile named "${profile.profile}".`);
  }
  if (errors.length > 0) return { errors };

  if (existing) profiles[profiles.indexOf(existing)] = profile;
  else profiles.push(profile);
  await saveProfiles();
  sendState();
  return { errors: [], id: profile.id };
}

async function deleteProfiles(ids) {
  const remove = new Set(ids ?? profiles.map((p) => p.id));
  for (const tab of tabs.filter((t) => remove.has(t.profileId))) await setProfile(tab, null);
  for (const id of remove) {
    profileSessions.delete(id);
    delete lockedMap()[id];
    // Deleting a profile also deletes its logins and site data.
    await session.fromPartition(profilePartition(id)).clearStorageData().catch(() => {});
  }
  profiles = profiles.filter((p) => !remove.has(p.id));
  writeData('locked-accounts.json', lockedMap());
  await saveProfiles();
  sendState();
}

function findProfile(id) {
  return profiles.find((p) => p.id === id) ?? null;
}

/**
 * Each profile has its own persistent session (cookies, logins, storage), shared by all of its tabs. Its
 * folder on disk is Partitions/profile-<id>[-<sessionKey>]: Clear all changes the key, so the account
 * starts a brand-new session and the old folder is deleted.
 */
function profilePartition(profileId) {
  const key = findProfile(profileId)?.sessionKey;
  return `persist:profile-${profileId}${key ? `-${key}` : ''}`;
}

// ---------- Groups ----------
//
// The browser works in one group of accounts at a time (settings.activeGroup, the profiles' Group
// value; '' = ungrouped). Only that group's accounts can be put on tabs, so groups never mix. Changing
// group is explicit: the window asks twice (impact, then typing the group's name) and the name is
// checked here too. Display names (settings.groupNames) are separate from the sheet's Group value,
// so renaming survives re-imports.

const GROUP_COLORS = ['#4c6ef5', '#12b886', '#f76707', '#e64980', '#7950f2', '#15aabf', '#fab005', '#82c91e'];
const groupKeyOf = (profile) => profile?.group ?? '';

function groupName(key) {
  return settings.groupNames?.[key] || key || 'Ungrouped';
}

function groupColor(key) {
  let hash = 0;
  for (const ch of String(key)) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  return GROUP_COLORS[Math.abs(hash) % GROUP_COLORS.length];
}

function groupList() {
  const counts = new Map();
  for (const p of profiles) counts.set(groupKeyOf(p), (counts.get(groupKeyOf(p)) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => (a === '') - (b === '') || a.localeCompare(b, undefined, { numeric: true }))
    .map(([key, count]) => ({ key, name: groupName(key), count, color: groupColor(key) }));
}

const hasActiveGroup = () => typeof settings.activeGroup === 'string' && profiles.some((p) => groupKeyOf(p) === settings.activeGroup);
const inActiveGroup = (profile) => Boolean(profile) && hasActiveGroup() && groupKeyOf(profile) === settings.activeGroup;

function persistSettings() {
  writeData('settings.json', settings);
}

function updateWindowTitle() {
  if (!win || win.isDestroyed()) return;
  win.setTitle(hasActiveGroup() ? `TabSolo — ${groupName(settings.activeGroup)}` : 'TabSolo');
}

/** Keeps the active group valid: with a single group it's chosen automatically; otherwise the user picks. */
function ensureActiveGroup() {
  if (!hasActiveGroup()) {
    const keys = [...new Set(profiles.map(groupKeyOf))];
    const next = keys.length === 1 ? keys[0] : null;
    if (settings.activeGroup !== next) {
      settings.activeGroup = next;
      persistSettings();
    }
  }
  // An account edited or re-imported into another group mustn't stay on a tab: groups never mix.
  const strays = tabs.filter((t) => t.profileId && !inActiveGroup(findProfile(t.profileId)));
  for (const tab of strays) setProfile(tab, null, { force: true });
  if (strays.length > 0) {
    notify(`${strays.length} tab${strays.length === 1 ? ' was' : 's were'} signed out: ${strays.length === 1 ? 'its account moved' : 'their accounts moved'} out of the group you're working in.`);
  }
  updateWindowTitle();
  sendState();
}

/**
 * The group is chosen on the start screen and stays for the whole session: accounts of different groups
 * never share a run. To work in another group the user restarts TabSolo (restartForGroup).
 */
const GROUP_LOCKED = 'TabSolo works in one group per session. To use another group, restart TabSolo and choose it on the start screen.';

function setActiveGroup(key) {
  settings.activeGroup = key;
  persistSettings();
  updateWindowTitle();
  sendState();
}

/** Only for a session that has no group yet (e.g. a sheet with several groups was imported during it). */
function switchGroup({ group } = {}) {
  const key = String(group ?? '');
  if (!profiles.some((p) => groupKeyOf(p) === key)) return { error: 'That group no longer exists.' };
  if (hasActiveGroup() && settings.activeGroup === key) return { ok: true };
  if (mode === 'browser' && hasActiveGroup()) return { error: GROUP_LOCKED };
  setActiveGroup(key);
  return { ok: true };
}

/** Closes everything and starts TabSolo again, at the start screen where the group is chosen. */
function restartForGroup() {
  app.relaunch();
  app.quit();
}

function renameGroup({ group, name } = {}) {
  const key = String(group ?? '');
  if (!profiles.some((p) => groupKeyOf(p) === key)) return { error: 'That group no longer exists.' };
  const text = String(name ?? '').trim().slice(0, 40);
  // Switching is confirmed by typing the group's name, so two groups must never share one.
  const taken = groupList().find((g) => g.key !== key && g.name.trim().toLowerCase() === (text || key).toLowerCase());
  if (taken) return { error: `Another group is already called "${taken.name}".` };
  settings.groupNames = { ...(settings.groupNames ?? {}) };
  if (!text || text === key) delete settings.groupNames[key];
  else settings.groupNames[key] = text;
  persistSettings();
  updateWindowTitle();
  sendState();
  return { ok: true, name: groupName(key) };
}

// ---------- Account proxies ----------
//
// Accounts take their IPs from the proxy pool entered on the start screen; proxies in the sheet's Proxy
// columns are kept with the profile but not used for browsing. Bot protection trusts an account that
// keeps the same cookies, device and IP, so the account gets a pool proxy pinned to it (`pinnedProxy`)
// and keeps it on every launch: on a list, one no other account is pinned to; on a rotating gateway, a
// sticky session of its own. A pin is redone only if it no longer belongs to the current pool; New IP
// and Clear all move the account to a fresh pin. A Direct launch puts accounts on the local IP.

function pinBelongsToPool(pin) {
  if (!pin?.proxy || !pool?.enabled) return false;
  if (pool.kind === 'rotating') return pin.gateway === pool.gatewayKey;
  return pool.list.some((p) => proxyKey(p) === proxyKey(pin.proxy));
}

/** Pins a pool proxy to the account (avoiding other accounts' pins and `avoid`) and saves it. */
function pinPoolProxy(profile, region, avoid = null) {
  const taken = new Set(profiles.filter((p) => p.id !== profile.id && p.pinnedProxy).map((p) => proxyKey(p.pinnedProxy.proxy)));
  if (avoid) taken.add(proxyKey(avoid));
  const proxy = pool.pick(region, taken);
  if (!proxy || proxyKey(proxy) === proxyKey(avoid)) return null;
  profile.pinnedProxy = { proxy, gateway: pool.gatewayKey };
  saveProfiles();
  return proxy;
}

/** The proxy an account uses now: its pinned start-screen pool proxy ({ kind: 'pinned' }), or the local IP ({ kind: 'direct' }). */
function accountProxy(profile, region) {
  if (config.startDirect || !pool?.enabled) return { proxy: null, kind: 'direct' };
  if (pinBelongsToPool(profile.pinnedProxy)) return { proxy: profile.pinnedProxy.proxy, kind: 'pinned' };
  const proxy = pinPoolProxy(profile, region);
  return proxy ? { proxy, kind: 'pinned' } : { proxy: null, kind: 'direct' };
}

/** New IP for an account: a fresh pin from the start-screen pool; { error } when there's none to take. */
function nextAccountProxy(profile, current, region) {
  if (!pool?.enabled) return { error: 'There is no start-screen proxy pool to take a new IP from.' };
  const proxy = pinPoolProxy(profile, region, current);
  return proxy ? { proxy, kind: 'pinned' } : { error: 'Every proxy in the start-screen pool is already pinned to an account.' };
}

// Rolling buffer of recent user-facing notices so the status strip's history button can show the
// last 50. Each entry is { text, at }. Non-blocking: a push can happen before win is ready.
const recentNotices = [];
function notify(text) {
  const t = String(text ?? '');
  if (!t) return;
  recentNotices.push({ text: t, at: Date.now() });
  if (recentNotices.length > 50) recentNotices.shift();
  win?.webContents.send('notice', t);
}
function listRecentNotices() { return recentNotices.slice().reverse(); }
ipcMain.handle('notices:recent', () => listRecentNotices());

/** The profile's session for this run, created on first use with the account's proxy (see above). */
function ensureProfileSession(profile) {
  let entry = profileSessions.get(profile.id);
  if (!entry) {
    const region = profile.pinnedProxy?.proxy?.region ?? pool.regions[0] ?? null;
    const chosen = accountProxy(profile, region);
    const partition = profilePartition(profile.id);
    entry = {
      partition, proxy: chosen.proxy, proxyInfo: chosen, region, profileId: profile.id,
      ready: applyProxy(session.fromPartition(partition), chosen.proxy),
    };
    profileSessions.set(profile.id, entry);
  }
  return entry;
}

function profileSessionFor(partition) {
  return [...profileSessions.values()].find((entry) => entry.partition === partition) ?? null;
}

// ---------- Sessions & proxies ----------

/**
 * Points a session at a proxy and drops pooled connections so the next request uses the new exit IP.
 * The auth cache is cleared too: rotating gateways keep the same host, and Chromium would otherwise
 * keep sending the previous session's username.
 */
async function applyProxy(ses, proxy) {
  stealthifySession(ses);
  await ses.setProxy(proxy ? { proxyRules: proxyRule(proxy), proxyBypassRules: '<local>' } : { mode: 'direct' });
  await ses.clearAuthCache();
  await ses.closeAllConnections();
  // Proxied tabs must not advertise this computer's public or LAN IP alongside the proxy's exit IP.
  // disable_non_proxied_udp routes WebRTC through the proxy's TCP transport, so the browserleaks
  // "Local IP" field goes blank and WebRTC can't fingerprint the real public IP. Direct tabs stay on
  // Chromium's default policy to keep real-time apps working.
  const policy = proxy ? 'disable_non_proxied_udp' : 'default';
  for (const tab of tabs) {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed() || contents.session !== ses) continue;
    try { contents.setWebRTCIPHandlingPolicy(policy); } catch {}
  }
}

// ---------- Session restore ----------
//
// Last session's open tabs are persisted to data/session.json on every structural change (create,
// close, navigate, set-profile, note, color). On the next launch, if the saved session matches the
// current isolation mode + group, startSession reopens those tabs INSTEAD of the configured N blank
// ones. endSession explicitly clears the snapshot — "End session" is a reset, not a pause.

const SESSION_FILE = () => dataPath('session.json');
let saveSessionTimer = null;
function saveSessionState() {
  if (mode !== 'browser') return;
  clearTimeout(saveSessionTimer);
  saveSessionTimer = setTimeout(() => {
    try {
      const payload = {
        isolation: config.isolation,
        activeGroup: settings?.activeGroup ?? null,
        savedAt: Date.now(),
        groups: groups.map((g) => ({ id: g.id, name: g.name, color: g.color, collapsed: g.collapsed })),
        tabs: tabs
          .filter((t) => t.partition !== SHEETS_PARTITION)
          .map((t) => {
            const url = t.view?.webContents?.getURL?.() || t.lastURL || '';
            return {
              url: /^https?:/i.test(url) ? url : (t.lastURL || ''),
              profileId: t.profileId || null,
              color: t.color || null,
              note: t.note || '',
              pinned: Boolean(t.pinned),
              groupId: t.groupId || null,
            };
          })
          .filter((t) => t.url),
      };
      writeData('session.json', payload);
    } catch {}
  }, 500);
}
function clearSessionState() {
  try { fs.unlinkSync(SESSION_FILE()); } catch {}
}
function loadSessionState() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_FILE(), 'utf8'));
    if (!data || !Array.isArray(data.tabs)) return null;
    return data;
  } catch { return null; }
}

async function startSession(newConfig) {
  config = newConfig;
  writeData('config.json', config);
  const runtimeConfig = config.proxySource === 'remote'
    ? { ...config, proxySource: 'list', proxyList: await fetchRemoteProxyList(config.remote) }
    : config;
  pool = createPool(runtimeConfig);
  // Each tab sets its own page clock once its proxy is in place. The computer's clock stays as it is.
  tabs = [];
  selectedId = null;
  nextSlot = 1;
  sharedProxy = null;
  if (config.isolation === 'shared') {
    sharedProxy = config.startDirect ? null : pool.next();
    await applyProxy(session.fromPartition(SHARED_PARTITION), sharedProxy);
  }
  mode = 'browser';

  // Check for a previous session, but ASK the user before restoring. Auto-restore surprised
  // users with 20 old tabs they didn't want — now it's always a conscious choice. Mismatched
  // isolation / group skips the prompt entirely (the saved tabs wouldn't make sense in the new
  // scope); the saved file is kept until the user explicitly starts fresh.
  const saved = loadSessionState();
  const matches = saved
    && saved.tabs.length > 0
    && saved.isolation === config.isolation
    && saved.activeGroup === (settings?.activeGroup ?? null);
  let restore = false;
  if (matches && win) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: [`Restore ${saved.tabs.length} tabs`, 'Start fresh'],
      defaultId: 0,
      cancelId: 1,
      message: `Restore ${saved.tabs.length} tab${saved.tabs.length === 1 ? '' : 's'} from last session?`,
      detail: 'Your previous tabs, profiles, colors, notes, groups and pinned state will be reopened.',
    });
    restore = response === 0;
    if (!restore) clearSessionState();
  }

  if (restore) {
    groups = Array.isArray(saved.groups) ? saved.groups.map((g) => ({
      id: g.id, name: g.name || 'Group', color: g.color || TAB_GROUP_COLORS[0], collapsed: Boolean(g.collapsed),
    })) : [];
    for (let i = 0; i < saved.tabs.length; i++) {
      const row = saved.tabs[i];
      const tab = createTab({ url: row.url, profileId: row.profileId, select: i === 0 });
      if (row.color) tab.color = row.color;
      if (row.note) setNote(tab, row.note);
      if (row.pinned) tab.pinned = true;
      if (row.groupId && groups.some((g) => g.id === row.groupId)) tab.groupId = row.groupId;
    }
    notify(`Restored ${saved.tabs.length} tab${saved.tabs.length === 1 ? '' : 's'} from last session.`);
  } else {
    // One account per tab, and no tab without one. The first always opens: a session needs a tab.
    for (let i = 0; i < config.tabCount; i++) {
      const free = nextUnusedProfile();
      if (i > 0 && !free && hasActiveGroup()) {
        notify(`Opened ${i} of ${config.tabCount} tabs: one for each usable account in ${groupName(settings.activeGroup)}.`);
        break;
      }
      createTab({ select: i === 0, profileId: free?.id ?? accountForTab() });
    }
  }
  sendState();
  saveSessionState();
  // Now that a pool and tabs exist, the watcher can open order tabs safely.
  if (settings.ordersPage || settings.autoOpenOrders) startLiveOrders();
}

// keepSnapshot: closing the window (esp. on macOS, where the app stays alive) must leave the saved
// tabs on disk so the next launch can still offer "Restore N tabs?". Only an explicit "Start Over"
// clears the snapshot.
function endSession({ keepSnapshot = false } = {}) {
  stopLiveOrders(); // no session to open order tabs into
  const open = tabs.map((t) => t.partition);
  for (const tab of tabs) destroyTab(tab);
  tabs = [];
  groups = [];
  profileSessions.clear();
  selectedId = null;
  mode = 'launcher';
  if (!keepSnapshot) clearSessionState();
  sendState();
  return forgetSessions(open); // resolves once fresh-start wipes are done (at once when the setting is off)
}

/** Per-tab proxy features need each tab to own its session. */
function perTabProxies() {
  return mode === 'browser' && config.isolation === 'perTab' && Boolean(pool?.enabled);
}

function newPartition() {
  // No "persist:" prefix: an in-memory session that disappears when the app quits.
  return `tab-${randomUUID()}`;
}

/** Clears a private tab session once no tab uses it; persistent sessions (shared, profiles) are kept. */
function releasePartition(partition) {
  if (tabs.some((t) => t.partition === partition)) return;
  if (partition.startsWith('persist:')) {
    if (freshStartApplies(partition)) wipeSession(session.fromPartition(partition)).catch(() => {});
    return;
  }
  session.fromPartition(partition).clearStorageData().catch(() => {});
}

// Fresh start (Settings → Browsing): an account stays signed in only while one of its tabs is open. Its
// saved session is wiped when its last tab closes and when TabSolo closes. The Google Sheets sign-in is
// a tool, not an account, and is kept.
const freshStartApplies = (partition) => settings.freshStart === true && partition.startsWith('persist:') && partition !== SHEETS_PARTITION;
function forgetSessions(partitions) {
  return Promise.all([...new Set(partitions)].filter(freshStartApplies).map((p) => wipeSession(session.fromPartition(p)).catch(() => {})));
}

// Kept logins. Chromium ends a cookie that has no expiry date when the app closes, even in a saved
// session, and that is how many sites hold a login (Ticketmaster's SID). So in a saved session those
// cookies are given a date once they have stopped changing, and the account is still signed in next
// time. Fresh start is the opposite promise: then they are left to end with the app.
const KEPT_COOKIE_SECONDS = 400 * 24 * 60 * 60; // Chromium's own cap on a cookie's life
const loginSweeps = new WeakMap(); // session → the pass waiting to run

function keepLoginsSoon(ses) {
  clearTimeout(loginSweeps.get(ses));
  loginSweeps.set(ses, setTimeout(() => { loginSweeps.delete(ses); keepLogins(ses).catch(() => {}); }, 2000));
}

// shortcut: a cookie the site changes in the few ms between the read and the write here gets its old value
// back; waiting for 2 s of quiet first makes that rare. Keep copies aside instead if a login is ever lost to it.
async function keepLogins(ses) {
  if (!ses.isPersistent() || settings.freshStart === true) return;
  const undated = (await ses.cookies.get({})).filter((cookie) => cookie.session);
  for (const cookie of undated) {
    await ses.cookies.set({
      url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
      name: cookie.name, value: cookie.value, path: cookie.path, secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite,
      ...(cookie.hostOnly ? {} : { domain: cookie.domain }), // a cookie for one host stays for that host only
      expirationDate: Date.now() / 1000 + KEPT_COOKIE_SECONDS,
    }).catch(() => {}); // one Chromium won't take back stays as the site set it
  }
  if (undated.length) await ses.cookies.flushStore(); // on disk now, so a crash right after signing in keeps the login
}

// ---------- Tabs ----------

function createTab({ url = config.startURL, opener = null, after = null, select = true, profileId = null, fixedPartition = null, popup = null } = {}) {
  const tab = {
    id: randomUUID(),
    slot: 0,
    partition: SHARED_PARTITION,
    proxy: null,
    region: pool.regions[0] ?? null,
    view: null,
    error: null,
    lastURL: toURL(url),
    pendingURL: null,
    authAttempts: 0,
    color: null,
    note: '',
    timer: null,
    timerDone: false,
    timezone: null,
    pageZone: null,
    profileId: inActiveGroup(findProfile(profileId)) ? profileId : null,
    popup, // a window.open: adopt Chromium's existing WebContents to retain its opener
  };
  let ready = Promise.resolve();
  const profile = opener || fixedPartition ? null : findProfile(tab.profileId);
  if (fixedPartition) {
    // Dedicated persistent session (currently used by Google Sheets import tabs); always direct.
    Object.assign(tab, { partition: fixedPartition, proxy: null, region: null, slot: nextSlot++ });
    ready = applyProxy(session.fromPartition(fixedPartition), null);
  } else if (profile) {
    const entry = ensureProfileSession(profile);
    Object.assign(tab, { partition: entry.partition, proxy: entry.proxy, region: entry.region, slot: nextSlot++ });
    ready = entry.ready;
  } else if (opener) {
    // Popups stay in their opener's session so logins, the IP and the profile carry over.
    Object.assign(tab, {
      partition: opener.partition, proxy: opener.proxy, region: opener.region, slot: opener.slot, color: opener.color,
      profileId: opener.profileId,
    });
  } else if (config.isolation === 'shared') {
    Object.assign(tab, { proxy: sharedProxy, slot: nextSlot++ });
  } else {
    Object.assign(tab, { partition: newPartition(), slot: nextSlot++ });
    tab.proxy = config.startDirect ? null : pool.next(tab.region);
  }

  tab.view = createView(tab);
  if (!opener && !profile && !fixedPartition && config.isolation === 'perTab') ready = applyProxy(tab.view.webContents.session, tab.proxy);

  const anchor = after ? tabs.indexOf(after) : -1;
  if (anchor === -1) tabs.push(tab);
  else tabs.splice(anchor + 1, 0, tab);

  if (popup) {
    tab.view.webContents.once('did-finish-load', () => {
      const contents = tab.view.webContents;
      pushPageUA(contents);
      preparePageClock(tab).catch((error) => notify(`Popup clock setup failed: ${error.message}`));
    });
  } else loadWhenReady(tab, ready, url);
  if (select) selectTab(tab.id);
  else sendState();
  return tab;
}

// Fires the TM seat-match overlay when a tab reaches an event or ticket page and we have an order
// pinned to it. Covers primary (ticketmaster.com/event/<id>) and verified-resale (same host, same
// path shape but different seatmap React tree). Idempotent per order id: the injected script tags
// window.__fleetSeatMatch so re-navigation inside the same event doesn't double-install.
// ---------- Recorder ----------
//
// When active, every tab's page gets a listener script injected on each load. The script posts
// click / input / change / submit / keydown events via window.postMessage; stealth-preload.js
// catches those and ipc-sends them here. Events accumulate in `recordedActions` until the user
// stops recording, at which point we write a JSON file into the user data folder and surface the
// path via a notice. Replay is a later feature — this phase is just capturing the ground truth.

let recordingActive = false;
let recordedActions = [];
let recordingStartedAt = 0;

function startRecording() {
  if (recordingActive) return;
  recordingActive = true;
  recordedActions = [];
  recordingStartedAt = Date.now();
  // Inject into every currently-open tab right now.
  for (const tab of tabs) injectRecorderInto(tab);
  notify('Recording started. Do the flow, then click Stop recording.');
  sendState();
}

async function stopRecording({ name = null, orderContext = null } = {}) {
  if (!recordingActive) return null;
  recordingActive = false;
  const actions = autoBindActions(recordedActions, orderContext);
  // Save as a playbook if a name was provided; otherwise still drop a raw recording file so no
  // work is lost. The renderer gives the user a chance to name it when they stop.
  const result = { count: actions.length };
  if (name && name.trim()) {
    try {
      const hostPatterns = Array.from(new Set(actions.map((a) => {
        try { return new URL(a.url || '').hostname; } catch { return null; }
      }).filter(Boolean))).slice(0, 5);
      const pb = playbooksStore.savePlaybook(app.getPath('userData'), {
        name: name.trim(), hostPatterns, actions,
      });
      result.playbook = pb;
      notify(`Saved playbook "${pb.name}" (${pb.actions.length} actions).`);
    } catch (error) {
      notify(`Could not save playbook: ${error.message}`);
    }
  } else {
    const file = dataPath(`recording-${recordingStartedAt}.json`);
    try {
      fs.writeFileSync(file, JSON.stringify({ actions }, null, 2));
      result.file = file;
      // Return the actions so the renderer can show a review-and-prune step before the user
      // commits to a playbook name. The file above is the untouched backup.
      result.actions = actions;
      notify(`Recorded ${actions.length} actions. Review and save.`);
    } catch (error) {
      notify(`Recording stopped but could not be saved: ${error.message}`);
    }
  }
  recordedActions = [];
  sendState();
  return result;
}

// Pulls variable-binding hints from the order the user had in focus when recording started.
function autoBindActions(actions, orderContext) {
  if (!orderContext) return actions;
  return playbooksStore.autoBindVariables(actions, { order: orderContext });
}

function injectRecorderInto(tab) {
  const contents = tab?.view?.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.executeJavaScript(buildRecorderScript(), true).catch(() => {});
}

// ---------- Playbook replay ----------
//
// Running a playbook against a tab injects the replayer script. Each action can carry a
// `varBinding` that we substitute from the live order before injection. The script posts
// progress back via window.postMessage, which the stealth preload already forwards to the main
// process (same bridge the recorder uses, but tagged with __fleetReplay instead).
//
// Mid-replay the page may navigate; the script bails cleanly and we re-inject on did-navigate so
// multi-page flows (login → event → checkout) can carry through.

const replayRuns = new Map(); // runId → { tabId, playbookId, order, startedAt, log: [] }

// Opens a NEW tab at the given URL and runs the playbook against it once the page settles.
// Useful when the user wants to replay against an arbitrary event URL instead of whatever is on
// the currently selected tab.
async function runPlaybookOnURL(url, playbookId, orderContext = null, { profileId = null } = {}) {
  if (!url || !/^https?:/i.test(url)) return { error: 'Give a valid https:// URL.' };
  const playbook = playbooksStore.readPlaybook(app.getPath('userData'), playbookId);
  if (!playbook) return { error: 'Playbook not found.' };
  const tab = createTab({ url, select: true, profileId: profileId ?? accountForTab() });
  // Wait for the tab to finish loading, then kick off the replay. 10s cap so a stuck proxy
  // doesn't hang the UI forever — the replay still runs after that, just maybe on a half-loaded
  // page which the user can then abort.
  const contents = tab.view.webContents;
  await new Promise((resolve) => {
    const done = () => { contents.off('did-stop-loading', done); resolve(); };
    contents.on('did-stop-loading', done);
    setTimeout(done, 10_000);
  });
  return runPlaybookOnTab(tab.id, playbookId, orderContext);
}

/** Walks `actions`, substituting variables against the live order. Seat-click actions with a
 * [lowSeat..highSeat] range get expanded into one click per seat so the full group is carted. */
function materializeActions(actions, order) {
  if (!order) return (actions || []).map((a) => playbooksStore.substitute(a, {}));
  const low = Number(order.lowSeat ?? order.low_seat) || null;
  const high = Number(order.highSeat ?? order.high_seat) || low;
  const seatRange = low && high && high >= low
    ? Array.from({ length: high - low + 1 }, (_, i) => low + i)
    : (low ? [low] : null);
  const out = [];
  for (const action of actions || []) {
    if (action.varBinding?.field === 'seat' && seatRange && seatRange.length > 1 && action.type === 'click') {
      // One click per seat in the range. The target seat's data-seat-name attribute is the only
      // thing that differs between clicks; the rest of the describe() payload stays the same so
      // the replayer finds the right <circle> element each time.
      for (const seatNumber of seatRange) {
        const clone = JSON.parse(JSON.stringify(action));
        if (clone.el?.attrs) {
          if (clone.el.attrs['data-seat-name']) clone.el.attrs['data-seat-name'] = String(seatNumber);
          if (clone.el.attrs['data-seat']) clone.el.attrs['data-seat'] = String(seatNumber);
        }
        out.push(clone);
      }
    } else {
      out.push(playbooksStore.substitute(action, order));
    }
  }
  return out;
}

async function runPlaybookOnTab(tabId, playbookId, orderContext = null) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return { error: 'Tab not found.' };
  const playbook = playbooksStore.readPlaybook(app.getPath('userData'), playbookId);
  if (!playbook) return { error: 'Playbook not found.' };
  const runId = randomUUID();
  const profile = findProfile(tab.profileId);
  const actions = materializeActions(playbook.actions || [], orderContext || {})
    .map((action) => playbooksStore.fillRedacted(action, profile));
  // `actions` is materialized once; `offset` is the absolute index of the injected script's step 0
  // and `next` the absolute index of the next step to run, so resumes never jump backwards.
  replayRuns.set(runId, { tabId, playbookId, orderContext, startedAt: Date.now(), log: [], tab, actions, offset: 0, next: 0 });
  tab.playbookRunId = runId;
  updateTabThrottling();
  const script = buildReplayerScript(actions, { runId, stepDelayMs: 900 });
  try {
    await tab.view.webContents.executeJavaScript(script, true);
    return { ok: true, runId };
  } catch (error) {
    replayRuns.delete(runId);
    return { error: error?.message || 'Replay injection failed.' };
  }
}

// When the page navigates mid-run, re-inject the steps that haven't completed yet. Finished,
// failed and cancelled runs are already removed from replayRuns, so they never resume.
function maybeResumeReplayer(tab) {
  const run = tab.playbookRunId && replayRuns.get(tab.playbookRunId);
  if (!run) return;
  const remaining = run.actions.slice(run.next);
  if (remaining.length === 0) return;
  run.offset = run.next;
  const script = buildReplayerScript(remaining, { runId: tab.playbookRunId, stepDelayMs: 900 });
  tab.view.webContents.executeJavaScript(script, true).catch(() => {});
}

function stopPlaybook(runId) {
  const run = replayRuns.get(runId);
  if (!run) return;
  replayRuns.delete(runId);
  const tab = tabs.find((t) => t.id === run.tabId);
  if (tab?.view?.webContents && !tab.view.webContents.isDestroyed()) {
    tab.view.webContents.executeJavaScript('window.__fleetReplayRun = null;').catch(() => {});
  }
  if (tab) tab.playbookRunId = null;
  updateTabThrottling();
}

ipcMain.on('record:action', (event, action) => {
  if (!recordingActive) return;
  const senderTab = tabs.find((t) => t.view?.webContents === event.sender);
  recordedActions.push({
    tabId: senderTab?.id ?? null,
    profileId: senderTab?.profileId ?? null,
    ...action,
  });
  // Cap in-memory recording at a safe ceiling so a runaway page can't blow up memory.
  if (recordedActions.length > 20_000) {
    recordedActions.splice(0, recordedActions.length - 20_000);
  }
  // Tick the UI counter every 5 actions so the Record button shows live progress.
  if (recordedActions.length % 5 === 0) sendState();
});

// Statuses that mean "this step finished"; captcha/resumed reports use step -1 and don't move.
const REPLAY_STEP_DONE = new Set(['click', 'input', 'change', 'submit', 'keydown', 'navigate', 'skip', 'skipped', 'wait']);

ipcMain.on('replay:progress', (event, info) => {
  const run = replayRuns.get(info.runId);
  if (!run) return;
  run.log.push(info);
  if (Number.isInteger(info.step) && info.step >= 0 && REPLAY_STEP_DONE.has(info.status)) {
    run.next = Math.max(run.next, run.offset + info.step + 1);
  }
  const tab = tabs.find((t) => t.id === run.tabId);
  const slot = tab?.slot ?? '?';
  if (info.status === 'done' || info.status === 'cancelled' || info.status === 'miss' || info.status === 'error') {
    replayRuns.delete(info.runId);
    if (tab) tab.playbookRunId = null;
    updateTabThrottling();
    if (info.status === 'done' || info.status === 'cancelled') {
      notify(`Playbook ${info.status === 'done' ? 'completed' : 'stopped'} on tab ${slot}.`);
      telemetryClient?.trackEvent(`playbook.${info.status}`);
    } else {
      // Status and step only: the detail can name what's on the page.
      telemetryClient?.trackError(`Playbook ${info.status} at step ${run.offset + info.step + 1}`, { kind: 'playbook' });
      notify(`Playbook stopped at step ${run.offset + info.step + 1} on tab ${slot}: ${info.detail || info.status}`);
    }
  } else if (info.status === 'captcha') {
    // Captcha / human-verification detected mid-flow — the operator needs to see this now.
    notify(`Captcha on tab ${slot} — playbook paused. Solve it and press ▶.`);
  } else if (info.status === 'resumed') {
    notify(`Playbook resumed on tab ${slot}.`);
  }
  // Forward to the renderer for a running progress UI.
  win?.webContents.send('playbook-progress', info);
});

// Per-tab URL watcher. The user sets a substring or /regex/ via the context menu; whenever this
// tab navigates to a matching URL, a system notification fires + the tab's "attention" flag flips
// so the strip shows a dot. One-shot per set — resets after firing to avoid spam.
function compileWatch(pattern) {
  if (!pattern) return null;
  const match = /^\/(.+)\/([gimsy]*)$/.exec(pattern);
  try {
    return match ? new RegExp(match[1], match[2]) : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch { return null; }
}
function checkWatchPattern(tab, url) {
  if (!tab.watchPattern) return;
  const re = compileWatch(tab.watchPattern);
  if (!re || !re.test(String(url ?? ''))) return;
  tab.attention = true;
  tab.watchPattern = null; // one-shot
  if (Notification.isSupported()) {
    const n = new Notification({
      title: `Tab ${tab.slot}: watched URL matched`,
      body: url,
    });
    n.on('click', () => { if (win && tabs.includes(tab)) { win.show(); selectTab(tab.id); } });
    n.show();
  }
  notify(`Tab ${tab.slot}: watched URL matched — ${url}`);
  win?.webContents.send('alert-sound');
  sendState();
}

/** Asks for the address to watch for, on this tab or on every tab in `tabIds`. */
function promptWatchPattern(tab, tabIds = [tab.id]) {
  // Electron doesn't ship a prompt dialog; renderer owns the UI prompt. Delegate via IPC.
  win?.webContents.send('prompt-watch', { tabIds, current: tab.watchPattern || '' });
}

const TICKETMASTER = /^https:\/\/([a-z0-9-]+\.)?ticketmaster\.(com|ca|co\.uk|de|fr|es|it|nl|com\.au|co\.nz|com\.mx)\//i;
const SEAT_FACETS = /^https:\/\/[a-z0-9.-]+\.ticketmaster\.[a-z.]+\/api\/ismds\/event\/[^/]+\/facets\?/i;
// Ticketmaster's standard-sale availability; the body is binary, the page decodes it.
const SEAT_STANDARD = /^https:\/\/[a-z0-9.-]+\.ticketmaster\.[a-z.]+\/avsc\/events\/[^/]+\/availability/i;
const SEAT_WORLD = 7302; // an isolated world, as for human input: page scripts can't see the price list
// Runs code in that world through the tab's preload, which doesn't wait for the page to stop loading.
let seatWorldNext = 0;
const seatWorldPending = new Map();
ipcMain.on('fleet:seat-world-done', (_event, id, value) => { seatWorldPending.get(id)?.(value); seatWorldPending.delete(id); });
function inSeatWorld(contents, code) {
  if (!contents || contents.isDestroyed()) return Promise.resolve(null);
  const id = ++seatWorldNext;
  return new Promise((resolve) => {
    seatWorldPending.set(id, resolve);
    setTimeout(() => { if (seatWorldPending.delete(id)) resolve(null); }, 5000); // page gone or navigating
    contents.send('fleet:seat-world', id, code);
  });
}

// Enumerated TLDs: the old `[a-z.]+` branch let `ticketmaster.evil.com` slip through and inject the
// live order record into an attacker's origin on a redirect chain. Real event pages put the event's
// name first (/ali-siddiq-…-12-11-2026/event/0D00…), so one name segment may come before /event/.
const TICKETMASTER_EVENT = /^https:\/\/(www\.)?ticketmaster\.(com|ca|co\.uk|de|fr|es|it|nl|com\.au|co\.nz|com\.mx)\/([^/?#]+\/)?(event|resale|exchange|t)\//i;
// The orders pinned in the window, newest first: each one's section and row are marked on the page of its own event.
let pinnedSeatOrders = [];
const seatOrderId = (order) => String(order?.order_id ?? order?.orderId ?? '');
// Takes an order's marks off the page, so the next order (or the same one again) starts clean.
const SEAT_CLEAR = 'window.__fleetSeatTeardown?.(); window.__fleetSeatMatch = null;';

/**
 * Marks an order's section and row on this tab's Ticketmaster page, but only the order whose event
 * the page is (event-match.js): with several orders open, a section and row alone say nothing about
 * which show they belong to. A page that is no open order's event is left, or made, unmarked.
 */
async function maybeInjectSeatMatcher(tab, url) {
  if (!url || !TICKETMASTER_EVENT.test(url)) return;
  const contents = tab.view?.webContents;
  if (!contents || contents.isDestroyed()) return;
  // The tab's own order first, then the one whose event was last opened in this tab from its note
  // (two orders can be for one event), then the pinned ones, newest first.
  const own = tabOrderPayload.get(tab);
  const pinned = [...pinnedSeatOrders].sort((a, b) => Number(seatOrderId(b) === tab.workingOrder) - Number(seatOrderId(a) === tab.workingOrder));
  const orders = [own, ...pinned].filter(Boolean);
  if (!orders.length) {
    // The order that was marked here is closed: its marks go with it.
    if (tab.seatMatchOn) { tab.seatMatchOn = false; inSeatWorld(contents, SEAT_CLEAR); }
    return;
  }
  // The page says which event it is once its HTML is in. Only the newest decision for a tab counts.
  const run = tab.seatMatchRun = (tab.seatMatchRun ?? 0) + 1;
  const read = await inSeatWorld(contents, PAGE_EVENT_SCRIPT);
  if (run !== tab.seatMatchRun || contents.isDestroyed()) return;
  // A page that could not be read (still loading, or gone) is known by the event id in its address alone.
  const page = pageEvent(read) ?? pageEvent({ path: url });
  const payload = orderForPage(orders, page);
  if (!payload) {
    // Not the event of any order here: nothing is marked, and the tab's own order says why on its note.
    const verdict = own && sameEvent(orderEvent(own), page);
    const text = verdict === 'no'
      ? `Not this order's event: this page is ${page.name || 'another event'}${page.date ? ` on ${page.date}` : ''}. Sec ${own.section || '?'} Row ${own.row || '?'} is not marked here.`
      : 'Could not confirm this page is the order\'s event, so no seats are marked. Open the event from the order\'s note.';
    tab.seatMatchSending = null;
    tab.seatMatchOn = false;
    inSeatWorld(contents, `${SEAT_CLEAR} window.__fleetSeatStatus = ${JSON.stringify(own ? { orderId: seatOrderId(own), text, tone: '#ff9f0a' } : null)};`);
    return;
  }
  const script = buildSeatMatchScript(payload);
  // Isolated world: the page shares the DOM but can't read the order or see this script. One send waits
  // at a time (a loading page holds it back); the script itself skips an order it already shows.
  if (tab.seatMatchSending === script) return;
  tab.seatMatchSending = script;
  tab.seatMatchOn = true;
  inSeatWorld(contents, script)
    .finally(() => { if (tab.seatMatchSending === script) tab.seatMatchSending = null; });
}

function createView(tab) {
  const view = new WebContentsView({
    ...(tab.popup?.webContents ? { webContents: tab.popup.webContents } : {}),
    webPreferences: {
      ...(tab.popup?.webPreferences ?? {}),
      partition: tab.partition,
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: throttled(tab),
      preload: STEALTH_PRELOAD,
      // Runs the stealth preload inside every iframe too. Headless-chrome detectors (HEADCHR_IFRAME)
      // read window.chrome on a child frame; without this the top document is patched but iframes
      // still expose "no chrome" and give the browser away.
      nodeIntegrationInSubFrames: true,
      // Hands the preload a stable per-session fingerprint seed so canvas noise stays the same for
      // every tab in this profile across reloads.
      additionalArguments: [`--fleet-seed=${partitionSeed(tab.partition)}`],
    },
  });
  const contents = view.webContents;
  // Set the WebRTC policy on this view immediately so a page that opens a RTCPeerConnection on load
  // can't harvest the local LAN IP before applyProxy runs its matching call. Proxied → UDP must go
  // through the proxy; direct → Chromium default so real-time apps work.
  try { contents.setWebRTCIPHandlingPolicy(tab.proxy ? 'disable_non_proxied_udp' : 'default'); } catch {}
  // Default-mute every new tab; only the currently selected tab plays audio. The user can flip
  // this per-tab from the context menu.
  try { contents.setAudioMuted(true); } catch {}
  // Page right-click context menu. Chromium leaves this to the embedder, so wire the standard
  // Copy / Paste / Cut / Select All / Undo / Redo / Reload / Open-link items ourselves. Without
  // this the page shows no menu at all when the user right-clicks text, which breaks mouse-driven
  // copy/paste on card numbers etc.
  contents.on('context-menu', (event, params) => {
    const t = [];
    if (params.linkURL) t.push(
      { label: 'Open Link in New Tab', click: () => createTab({ url: params.linkURL, opener: tab, after: tab }) },
      { label: 'Copy Link Address', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' },
    );
    if (params.hasImageContents) t.push(
      { label: 'Copy Image', click: () => contents.copyImageAt(params.x, params.y) },
      { label: 'Save Image As…', click: () => contents.downloadURL(params.srcURL) },
      { type: 'separator' },
    );
    if (params.isEditable) {
      t.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      t.push(
        { role: 'copy' },
        { type: 'separator' },
        { label: `Search "${params.selectionText.slice(0, 30)}" on Google`,
          click: () => createTab({ url: `https://www.google.com/search?q=${encodeURIComponent(params.selectionText)}`, opener: tab, after: tab }) },
      );
    } else {
      t.push(
        { label: 'Back', enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
        { label: 'Forward', enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
        { label: 'Reload', click: () => contents.reload() },
      );
    }
    if (t.length === 0) return;
    Menu.buildFromTemplate(t).popup({ window: win });
  });
  // Burn swaps a tab's view; events still arriving from the old one must not touch the tab.
  const current = () => tab.view === view;
  const update = () => current() && sendState();
  for (const event of ['page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-stop-loading']) {
    contents.on(event, update);
  }
  contents.on('page-favicon-updated', async (_event, favicons) => {
    if (!current()) return;
    const source = Array.isArray(favicons) && favicons.length > 0 ? favicons[0] : null;
    tab.faviconSource = source;
    const icon = await faviconDataURL(contents.session, source);
    // The tab may have moved on, or got a newer icon, while this one was downloading.
    if (!current() || tab.faviconSource !== source) return;
    tab.favicon = icon;
    sendFavicon(tab);
  });
  // Clear the favicon on navigation so a fast-nav flash from the previous site doesn't linger.
  contents.on('did-start-navigation', (details) => {
    if (!current() || !details.isMainFrame || details.isSameDocument) return;
    if (tab.favicon) { tab.favicon = null; sendFavicon(tab); }
    tab.faviconSource = null;
    // about:blank is only the document the timezone override needs before the real page.
    if (details.url !== 'about:blank') reapplyPageClock(tab);
  });
  // After the handler above: that one gives a debugger that is new its identity first.
  contents.on('did-start-navigation', (details) => {
    if (current() && !details.isSameDocument) reportChromeStorage(contents, details.url);
  });
  // Seat prices (Settings → Browsing): Ticketmaster's own availability data is read as it arrives, through
  // the debugger the page clock already uses, so the page makes no extra request and sees no hook.
  contents.on('did-start-navigation', (details) => {
    if (!current() || !details.isMainFrame || details.isSameDocument) return;
    tab.seatPrices = { ...newPrices(), requests: new Set() };
    if (!settings.seatPrices || !TICKETMASTER.test(details.url)) {
      // Off Ticketmaster, network inspection must stop.
      if (tab.networkEvents && contents.debugger.isAttached()) contents.debugger.sendCommand('Network.disable').catch(() => {});
      tab.networkEvents = false;
      return;
    }
    if (!attachPageDebugger(contents)) return;
    tab.networkEvents = true;
    contents.debugger.sendCommand('Network.enable').catch(() => {});
  });
  contents.debugger.on('message', (_event, method, params) => {
    // Not only for the current view: a new worker is held until prepareChildTarget lets it start.
    if (method === 'Target.attachedToTarget') prepareChildTarget(tab, contents, params);
  });
  contents.debugger.on('message', async (_event, method, params) => {
    const prices = tab.seatPrices;
    if (!current() || !prices || !settings.seatPrices) return;
    if (method === 'Network.responseReceived' && params.type !== 'Preflight' && (SEAT_FACETS.test(params.response.url) || SEAT_STANDARD.test(params.response.url))) {
      prices.requests.add(params.requestId);
      prices.standard ||= SEAT_STANDARD.test(params.response.url);
    }
    if (method !== 'Network.loadingFinished' || !prices.requests.delete(params.requestId)) return;
    // One paint at a time, then one more with whatever arrived meanwhile: Ticketmaster sends prices often.
    const paint = () => {
      if (prices.painting) { prices.again = true; return prices.painting; }
      prices.painting = (async () => {
        do {
          prices.again = false;
          const script = buildSeatPriceScript(prices);
          if (script && tab.seatPrices === prices) await inSeatWorld(contents, script);
        } while (prices.again && tab.seatPrices === prices && !contents.isDestroyed());
      })().finally(() => { prices.painting = null; });
      return prices.painting;
    };
    try {
      const { body, base64Encoded } = await contents.debugger.sendCommand('Network.getResponseBody', { requestId: params.requestId });
      const text = base64Encoded ? Buffer.from(body, 'base64').toString() : body;
      if (text.startsWith('{')) { addFacets(prices, JSON.parse(text), text); await paint(); }
    } catch {} // the page moved on, or the response wasn't the data expected
    // Standard-sale prices are binary: read them from the page once it has taken this response in.
    if (!prices.standard) return;
    for (const wait of [1500, 4000]) {
      await sleep(wait);
      if (tab.seatPrices !== prices || contents.isDestroyed()) return;
      try { addStandard(prices, await answered(contents.mainFrame.executeJavaScript(STANDARD_PRICE_READER))); await paint(); } catch {}
    }
  });
  contents.debugger.on('detach', () => {
    if (!current() || contents.isDestroyed() || contents.isDevToolsOpened()) return;
    setTimeout(() => current() && reapplyPageClock(tab), 50);
  });
  // The page itself has loaded (ads and trackers may keep going): its load slot is free for the next tab.
  const loaded = () => current() && releaseLoadSlot(tab);
  contents.on('did-finish-load', loaded);
  contents.on('did-stop-loading', loaded);
  // Remember where a main-frame navigation is heading, so a reload during it (e.g. after a proxy switch
  // drops connections) goes to that page rather than the last one that finished loading.
  contents.on('did-start-navigation', (details) => {
    if (current() && details.isMainFrame && !details.isSameDocument && details.url !== 'about:blank') tab.pendingURL = details.url;
  });
  // The page's own event data is in once its HTML is: the seat finder then decides again with it.
  contents.on('dom-ready', () => { if (current()) maybeInjectSeatMatcher(tab, contents.getURL()); });
  contents.on('did-navigate', (_event, url) => {
    if (!current()) return;
    tab.pendingURL = null;
    maybeInjectSeatMatcher(tab, url);
    if (recordingActive) injectRecorderInto(tab);
    checkWatchPattern(tab, url);
    maybeResumeReplayer(tab);
  });
  contents.on('did-navigate-in-page', (_event, url) => {
    if (!current()) return;
    maybeInjectSeatMatcher(tab, url);
    if (recordingActive) injectRecorderInto(tab);
    checkWatchPattern(tab, url);
    maybeAutoOTP(tab);
  });
  contents.on('did-stop-loading', () => { if (current()) maybeAutoOTP(tab); });
  contents.on('did-start-loading', () => {
    if (!current()) return;
    tab.error = null;
    sendState();
  });
  contents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (current() && isMainFrame) releaseLoadSlot(tab);
    if (!current() || !isMainFrame || code === -3) return; // -3: aborted (navigated away / download)
    tab.error = `${description || 'Load failed'} (${code})`;
    // Transient network errors (DNS fail, TCP reset, timeout, ERR_PROXY_CONNECTION_FAILED) often
    // succeed on a retry — the proxy pool rotation or a flaky upstream fix themselves after a
    // beat. Retry up to 2 times with escalating backoff, then stop and surface the error.
    const RETRYABLE = new Set([
      -101, // ERR_CONNECTION_RESET
      -105, // ERR_NAME_NOT_RESOLVED
      -106, // ERR_INTERNET_DISCONNECTED
      -118, // ERR_CONNECTION_TIMED_OUT
      -130, // ERR_PROXY_CONNECTION_FAILED
      -324, // ERR_EMPTY_RESPONSE
      -501, // ERR_INSECURE_RESPONSE
    ]);
    // Any failure that smells like the proxy itself cools that proxy down so the next tab (or the
    // same tab's auto-reload) doesn't pick the same bad IP. 5-minute cooldown by default.
    const PROXY_FAILURE_CODES = new Set([-130, -101, -118, -324, -111]);
    if (tab.proxy && pool?.markBad && PROXY_FAILURE_CODES.has(code)) {
      pool.markBad(tab.proxy, `net code ${code}`);
    }
    tab.autoReloadCount = tab.autoReloadCount ?? 0;
    if (RETRYABLE.has(code) && tab.autoReloadCount < 2) {
      tab.autoReloadCount++;
      const delay = 1500 * tab.autoReloadCount; // 1.5s, then 3s
      setTimeout(() => {
        if (!current() || tab.view.webContents.isDestroyed()) return;
        tab.error = `Retrying… (attempt ${tab.autoReloadCount})`;
        sendState();
        const url = intendedURL(tab);
        if (url) tab.view.webContents.loadURL(url).catch(() => {});
      }, delay);
    }
    sendState();
  });
  contents.on('did-finish-load', () => { if (current()) tab.autoReloadCount = 0; });
  contents.on('render-process-gone', (_event, details) => {
    if (!current()) return;
    tab.error = `Page stopped (${details.reason}). Reload to try again.`;
    telemetryClient?.trackError(`Tab process stopped: ${details.reason}`, { kind: 'crash' });
    sendState();
  });
  contents.setWindowOpenHandler(({ url }) => {
    // Pages may only open web pages: a popup loads through the main process, which would otherwise let
    // a site open file: or other local URLs it can't navigate to itself.
    if (!/^(https?:|about:blank$)/i.test(url)) return { action: 'deny' };
    // The supplied WebContents already owns the navigation and opener. Replacing it strands the
    // original navigation; starting another load loses window.opener.
    return { action: 'allow', createWindow: (options) => createTab({ url, opener: tab, after: tab, popup: options }).view.webContents };
  });
  contents.on('before-input-event', (event, input) => {
    // Electron menus don't see Ctrl+Tab while a page has focus on Windows.
    if (input.type === 'keyDown' && input.control && input.key === 'Tab') {
      event.preventDefault();
      cycleTab(input.shift ? -1 : 1);
    }
  });
  return view;
}

// ---------- Clock ----------
//
// A site sees the IP's location next to the browser's clock, and a US proxy with the computer's Korean
// timezone doesn't add up. Each tab's pages get that proxy's timezone through Chromium's timezone
// override, so the computer's clock is never changed and two proxies in different zones don't share
// one clock. The lookup runs before the first page load; later navigations keep the same override.
// Settings → "Match each tab's clock to its proxy".

const TZ_LOOKUPS = process.env.TABSOLO_TZ_LOOKUP_URL
  ? [process.env.TABSOLO_TZ_LOOKUP_URL]
  // Exit IPs are shared by many users and each free service limits by IP, so several are tried.
  : ['https://ipinfo.io/json', 'https://ipapi.co/json/', 'https://ipwho.is/', 'http://ip-api.com/json/?fields=status,timezone'];
/** The zone in a lookup answer: ipwho.is nests it as timezone.id, the others give a string. */
const zoneOf = (data) => validZone(typeof data?.timezone === 'string' ? data.timezone : data?.timezone?.id);
// Where a proxy's region is all that's known (the lookup failed).
const REGION_ZONES = {
  us: 'America/New_York', ca: 'America/Toronto', gb: 'Europe/London', uk: 'Europe/London', ie: 'Europe/Dublin',
  au: 'Australia/Sydney', nz: 'Pacific/Auckland', de: 'Europe/Berlin', fr: 'Europe/Paris', es: 'Europe/Madrid',
  it: 'Europe/Rome', nl: 'Europe/Amsterdam', mx: 'America/Mexico_City',
};
const proxyZones = new Map(); // proxyKey -> Promise<string | null>

function validZone(zone) {
  try {
    return zone ? new Intl.DateTimeFormat('en-US', { timeZone: String(zone) }).resolvedOptions().timeZone : null;
  } catch {
    return null;
  }
}

/** GETs JSON through a session (and so its proxy), answering the proxy's login; null on any failure. */
async function fetchJSONVia(ses, url, proxy) {
  try {
    const res = await requestVia(ses, url, proxy);
    noteClockSkew(res.serverDateMs);
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

// This computer's clock error vs real time, learned from the Date header the proxy lookups already get.
// The user is told; pages are never patched for it (a replaced Date.now is a tell any site can read).
let clockSkewMs = 0;
function noteClockSkew(serverDateMs) {
  const skew = clockSkewFrom(serverDateMs, Date.now(), clockSkewMs); // the same error read again is not a change
  if (skew === clockSkewMs) return;
  clockSkewMs = skew;
  if (!skew) return;
  const minutes = Math.max(1, Math.round(Math.abs(skew) / 60000));
  notify(`This computer's clock is about ${minutes} minute${minutes === 1 ? '' : 's'} ${skew > 0 ? 'slow' : 'fast'}. Sites compare it with their own, so turn on "Set time automatically" in this computer's date and time settings.`);
}

/**
 * The timezone of the proxy's exit IP, looked up once per proxy (a sticky session counts as its own
 * proxy). The lookup runs in a throwaway session with the same proxy, so it never touches an account's
 * cookies or cache. A failed lookup is retried after 10 minutes, not on every page load.
 */
function proxyZone(proxy) {
  const key = proxyKey(proxy);
  if (!proxyZones.has(key)) {
    proxyZones.set(key, (async () => {
      const ses = session.fromPartition(`tz-lookup-${randomUUID()}`);
      try {
        await applyProxy(ses, proxy);
        for (const url of TZ_LOOKUPS) {
          const zone = zoneOf(await fetchJSONVia(ses, url, proxy));
          if (zone) return zone;
        }
      } catch {} finally {
        // The session object lives for the run; its cache, cookies and sockets needn't.
        ses.clearStorageData().catch(() => {});
        ses.closeAllConnections().catch(() => {});
      }
      setTimeout(() => proxyZones.delete(key), 10 * 60 * 1000);
      return null;
    })());
  }
  return proxyZones.get(key);
}

const CLOCK_LOG = process.env.TABSOLO_CLOCK_LOG; // tests: don't touch a Windows timezone a previous build left behind
let clockZone = null; // no longer a process-wide zone; pages follow their own proxy

function runText(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { windowsHide: true, timeout: 15000 }, (error, stdout) => resolve(error ? null : String(stdout).trim()));
  });
}

async function restoreWindowsClock() {
  if (process.platform !== 'win32' || !settings.restoreZone) return;
  if (await runText('tzutil', ['/s', settings.restoreZone]) !== null) {
    settings.restoreZone = null;
    persistSettings();
  }
}

/** The switch in Settings: open tabs follow their own proxy, or go back to this computer's clock, at once. */
function clockSettingChanged() {
  settings.clockZone = null;
  persistSettings();
  Promise.all(tabs.map((tab) => preparePageClock(tab))).then(() => {
    if (mode !== 'browser') return;
    notify(settings.matchProxyTimezone
      ? "Each tab's clock follows that tab's proxy, not this computer's."
      : "Tabs are using this computer's clock again.");
  });
}

/** A guess when the IP lookup hasn't answered: the account's timezone, else the region's. */
function fallbackZone(tab) {
  return validZone(findProfile(tab.profileId)?.timeZone)
    || REGION_ZONES[String(tab.region ?? '').toLowerCase()]
    || null;
}

function attachPageDebugger(contents) {
  if (!contents || contents.isDestroyed()) return false;
  if (contents.debugger.isAttached()) return true;
  try {
    contents.debugger.attach('1.3');
    return true;
  } catch (error) {
    return /already attached/i.test(String(error?.message));
  }
}

// ---------- Client hints ----------
//
// Electron's pages call themselves Chromium. The debugger's user-agent override tells each page it is
// Google Chrome (no "Electron"), with Chromium's own platform version, architecture and bitness (read once from a hidden
// page, so they are exactly what this build would say). The override reaches the page's workers by
// itself; cross-origin iframes are separate debugger targets, so each is attached as it appears and given
// the same user agent and the tab's clock without pausing their startup.
const UA_HINTS = ['architecture', 'bitness', 'model', 'platform', 'platformVersion', 'wow64', 'formFactors'];
const asBrands = (list) => list.map(([brand, version]) => ({ brand, version }));
let uaMetadata = null;
let uaMetadataReady = Promise.resolve();

function loadUAMetadata() {
  uaMetadataReady = (async () => {
    // A file: text document, because about:blank and data: pages are not secure contexts and
    // navigator.userAgentData needs one.
    const view = new WebContentsView({ webPreferences: { partition: 'ua-probe', sandbox: true, contextIsolation: true } });
    let native;
    try {
      await view.webContents.loadURL(pathToFileURL(path.join(__dirname, 'clock.js')).href);
      native = await view.webContents.executeJavaScript(`navigator.userAgentData.getHighEntropyValues(${JSON.stringify(UA_HINTS)})`, true);
    } catch {
      native = {
        platform: process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
        platformVersion: process.getSystemVersion(), architecture: process.arch === 'arm64' ? 'arm' : 'x86',
        bitness: '64', model: '', mobile: false, wow64: false,
      };
    } finally {
      try { view.webContents.close(); } catch {}
    }
    uaMetadata = { ...native, brands: asBrands(CH_BRANDS), fullVersionList: asBrands(CH_FULL_BRANDS) };
  })();
  return uaMetadataReady;
}

// A debugger session has one auto-attach setting, and workers and iframes need opposite ones. A worker is
// held at its first statement until it has the languages: one started from a blob: URL otherwise reads
// the OS list first (measured: 5 to 26 of 30). A held iframe never starts at all (measured), so iframes
// are attached running. So a frame's own session holds its workers, and a second session to the same
// frame attaches its iframes. If the debugger goes away, Chromium starts the held workers by itself.
const WORKER_ATTACH = {
  autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
  filter: [{ type: 'worker' }, { type: 'service_worker' }, { exclude: true }],
};
const IFRAME_ATTACH = {
  autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  filter: [{ type: 'iframe' }, { exclude: true }],
};
const uaOverride = () => ({ userAgent: CLEAN_USER_AGENT, acceptLanguage: PAGE_LANGUAGES, userAgentMetadata: uaMetadata });
// Frames whose second session is on its way: it announces itself the way a new iframe does.
const secondSessions = new Set();
const identified = new WeakSet(); // pages whose debugger already carries all of this

/**
 * Makes a frame (the page, or a cross-origin iframe by its session) and, through auto-attach, its
 * workers and iframes read as Google Chrome in US English.
 */
function prepareFrameTarget(contents, sessionId, targetId) {
  const send = (method, args, session = sessionId) => contents.debugger.sendCommand(method, args, session);
  send('Emulation.setUserAgentOverride', uaOverride()).catch(() => {});
  send('Target.setAutoAttach', WORKER_ATTACH).catch(() => {});
  (async () => {
    targetId ||= (await send('Target.getTargetInfo')).targetInfo.targetId;
    secondSessions.add(targetId);
    const second = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Target.setAutoAttach', IFRAME_ATTACH, second.sessionId);
  })().catch(() => secondSessions.delete(targetId)); // the frame or the debugger is gone
}

const CHROME_STORAGE = 10 * 2 ** 30;
/**
 * Tells the site a frame is loading from the storage size Chrome tells it: what the site has stored + 10 GiB
 * (Chrome 148 on; measured in Chrome 158). Electron counts every site's storage as unlimited, and a page then
 * reads this computer's free disk space to the byte, the same number in every tab and account. Ticketmaster's
 * bot check and its sign-in page's device collector both read it.
 */
// shortcut: the number is set when the frame starts to load and does not grow as the page stores more, which Chrome's does; and the engine ignores it where less than 10 GiB is free (a nearly full disk, or a temporary tab, whose session lives in memory). Both need an engine change.
function reportChromeStorage(contents, url) {
  if (!/^https?:\/\//.test(url) || !contents.debugger.isAttached()) return;
  const { origin } = new URL(url);
  contents.debugger.sendCommand('Storage.getUsageAndQuota', { origin })
    .then(({ usage }) => contents.debugger.sendCommand('Storage.overrideQuotaForOrigin', { origin, quotaSize: usage + CHROME_STORAGE }))
    .catch(() => {}); // the tab or its debugger is gone
}

/** Gives a page its identity (see prepareFrameTarget), once per debugger. Sent before the first navigation; nothing until the metadata is known. */
function pushPageUA(contents) {
  if (!uaMetadata || !contents || contents.isDestroyed() || !attachPageDebugger(contents) || identified.has(contents)) return;
  identified.add(contents);
  contents.debugger.once('detach', () => identified.delete(contents));
  prepareFrameTarget(contents);
}

/** Gives a new cross-origin iframe or worker of a tab its identity and clock. A worker is held until this lets it start. */
// shortcut: a frame keeps the clock it was given even if the tab's zone changes later, until it navigates; track child sessions if that shows.
function prepareChildTarget(tab, contents, params) {
  const { type, targetId } = params.targetInfo;
  if (secondSessions.delete(targetId)) return;
  const send = (method, args) => contents.debugger.sendCommand(method, args, params.sessionId).catch(() => {});
  if (type === 'iframe') {
    prepareFrameTarget(contents, params.sessionId, targetId);
    if (tab.pageZone) send('Emulation.setTimezoneOverride', { timezoneId: tab.pageZone });
    return;
  }
  send('Emulation.setUserAgentOverride', uaOverride());
  send('Target.setAutoAttach', WORKER_ATTACH); // its own workers
  send('Runtime.runIfWaitingForDebugger');
}

/** Applies `zone` ('' = this computer's clock) to one page. Resolves false if Chromium rejects it. */
function pushPageZone(contents, zone) {
  if (!attachPageDebugger(contents)) return Promise.resolve(false);
  return contents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId: zone || '' })
    .then(() => true)
    .catch(() => false);
}

/**
 * Sets the page clock before its scripts run. On a fresh view the override command doesn't finish
 * until the first navigation, so it is sent and the caller navigates immediately; that navigation
 * is what applies it. On a page that's already open, the command is waited on.
 */
function setPageZone(contents, zone) {
  if (!contents || contents.isDestroyed()) return Promise.resolve(false);
  const pending = pushPageZone(contents, zone);
  if (!contents.getURL()) {
    pending.catch(() => {});
    return Promise.resolve(contents.debugger.isAttached());
  }
  return Promise.race([pending, sleep(3000).then(() => false)]);
}

/**
 * Makes the page clock follow this tab's proxy, whatever this computer's clock is set to. A timezone
 * set on the profile (the sheet's `timezone` column) is authoritative: deterministic and instant, with
 * no dependence on a free IP service that may be slow, rate-limited or flapping — which is what holds up
 * in real use. The proxy's exit IP is looked up only when the profile carries no timezone. Tabs with no
 * proxy, and the setting turned off, keep the computer's clock.
 * `tab.timezone` is the zone shown in the panel; `tab.pageZone` is the zone the page sees.
 */
async function preparePageClock(tab) {
  const contents = tab.view?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const proxy = tab.proxy;
  const assigned = proxy ? validZone(findProfile(tab.profileId)?.timeZone) : null;
  let lookedUp = null;
  if (proxy) {
    const pending = proxyZone(proxy); // cached per proxy; also feeds the clock-skew measurement
    if (assigned) pending.catch(() => {}); // assigned wins, but still learn the skew in the background
    else {
      lookedUp = await Promise.race([pending, sleep(6000).then(() => null)]);
      if (tab.proxy !== proxy || !tabs.includes(tab)) return;
    }
  }
  tab.timezone = assigned || lookedUp;
  const zone = settings.matchProxyTimezone && proxy ? (assigned || lookedUp || fallbackZone(tab)) : null;
  if (!zone) {
    // Nothing to follow: leave the computer's clock, and don't attach a debugger just to say so.
    tab.pageZone = null;
    if (contents.debugger.isAttached()) await setPageZone(contents, '');
    sendState();
    return;
  }
  tab.pageZone = zone;
  // Force it: the override is sent and applies on the next navigation even when the confirmation races
  // out on a slow PC, and reapplyPageClock re-pushes it each navigation, so never drop a tab with a
  // known proxy zone back to this computer's clock just because the ack was slow.
  await setPageZone(contents, zone);
  if (tab.proxy !== proxy || !tabs.includes(tab)) return;
  sendState();
}

/** Keeps a tab's page clock on its proxy across navigations, without waiting on the navigation. */
function reapplyPageClock(tab) {
  const contents = tab.view?.webContents;
  if (!contents || contents.isDestroyed() || contents.isDevToolsOpened?.()) return;
  const zone = settings.matchProxyTimezone ? (tab.pageZone || '') : '';
  if (!zone && !contents.debugger.isAttached()) return;
  // After DevTools the debugger is new: its identity and iframe overrides went with the old one.
  if (!contents.debugger.isAttached()) pushPageUA(contents);
  pushPageZone(contents, zone).then((ok) => {
    if (!ok && zone && tabs.includes(tab) && tab.view?.webContents === contents) {
      tab.pageZone = null;
      sendState();
    }
  });
}

// ---------- Load scheduling ----------

// Loading every tab at once (launch, Refresh all, New IPs: all, assigning profiles) makes the tab on
// screen compete with dozens of others for CPU and bandwidth (measured: 15 Ticketmaster tabs made the
// visible one take 20 s instead of ~5 s; far worse on a slower PC through proxies). So the selected tab
// loads immediately and alone, and background tabs queue, loading BACKGROUND_LOADS at a time once it's done.
// A load holds its slot until the page has loaded, failed, or LOAD_SLOT_MS passed (a stuck proxy
// mustn't block the queue). Selecting a waiting tab loads it straight away.
// Sized to the machine: 4 was right on 8 cores; a 2-core laptop chokes on 4 and a 16-core desktop idles.
// TABSOLO_BACKGROUND_LOADS overrides it (tests, support).
const BACKGROUND_LOADS = Number(process.env.TABSOLO_BACKGROUND_LOADS) || Math.min(8, Math.max(3, Math.floor(os.availableParallelism() / 2)));
const LOAD_SLOT_MS = 15000;
const loadQueue = [];
const loadSlots = new Map(); // tab -> timeout

function loadInTab(tab, input) {
  const url = toURL(input);
  if (!url) return;
  tab.lastURL = url;
  tab.error = null;
  // The tab's session is still getting its proxy: loading now could reach the site from the wrong IP.
  if (tab.gate) {
    tab.gate.url = url;
    return;
  }
  // Failures are reported through did-fail-load.
  scheduleLoad(tab, () => tab.view.webContents.loadURL(url).catch(() => {}));
}

/**
 * Loads `url` in the tab once `ready` (its session's proxy setup) settles. Navigations asked for
 * meanwhile replace `url` instead of loading early; a newer gate on the tab supersedes this one.
 */
function loadWhenReady(tab, ready, url) {
  const gate = { url };
  tab.gate = gate;
  return Promise.resolve(ready).then(async () => {
    if (tab.gate !== gate) return;
    // The page's first script must already see Google Chrome and the proxy's timezone, not this
    // computer's. But a failure here (e.g. the view was swapped mid-lookup) must never strand the gate:
    // the page not loading at all, with refresh dead too, is far worse than a tab on the computer's clock.
    try { await uaMetadataReady; } catch {}
    if (tab.gate !== gate) return;
    try { pushPageUA(tab.view?.webContents); } catch {}
    try { await preparePageClock(tab); } catch {}
    if (tab.gate !== gate) return;
    tab.gate = null;
    loadInTab(tab, gate.url);
  }, (error) => {
    if (tab.gate !== gate) return;
    tab.gate = null;
    tab.error = `Proxy setup failed: ${error.message}`;
    pumpLoads();
  }).finally(sendState);
}

/** The page a tab is on or heading to: a load waiting for the tab to be ready, one under way, else the current page. */
function intendedURL(tab) {
  const contents = tab.view.webContents;
  return tab.gate?.url || tab.pendingURL || contents.getURL() || tab.lastURL;
}

function reloadTab(tab) {
  tab.error = null;
  // Its page loads as soon as the tab is ready.
  if (tab.gate) return;
  const contents = tab.view.webContents;
  if (tab.pendingURL) loadInTab(tab, tab.pendingURL);
  else if (contents.getURL()) scheduleLoad(tab, () => tab.view.webContents.reload());
  else loadInTab(tab, tab.lastURL);
}

function scheduleLoad(tab, start) {
  tab.queuedLoad = start;
  if (tab.id === selectedId) return startQueuedLoad(tab);
  if (!loadQueue.includes(tab)) loadQueue.push(tab);
  pumpLoads();
  sendState();
}

function startQueuedLoad(tab) {
  const start = tab.queuedLoad;
  const queued = loadQueue.indexOf(tab);
  if (queued !== -1) loadQueue.splice(queued, 1);
  tab.queuedLoad = null;
  if (!start || !tabs.includes(tab) || tab.view.webContents.isDestroyed()) return;
  releaseLoadSlot(tab, false);
  loadSlots.set(tab, setTimeout(() => releaseLoadSlot(tab), LOAD_SLOT_MS));
  start();
}

function releaseLoadSlot(tab, pump = true) {
  const timeout = loadSlots.get(tab);
  if (timeout === undefined) return;
  clearTimeout(timeout);
  loadSlots.delete(tab);
  if (pump) pumpLoads();
}

function pumpLoads() {
  const selected = selectedTab();
  // The selected tab goes first, including while it's still being prepared to load.
  const limit = selected && (loadSlots.has(selected) || selected.gate) ? 0 : BACKGROUND_LOADS;
  let background = [...loadSlots.keys()].filter((t) => t !== selected).length;
  while (loadQueue.length > 0 && background < limit) {
    startQueuedLoad(loadQueue[0]);
    background++;
  }
  sendState();
}

/** Drops a closed tab from the load queue and frees its slot. */
function forgetLoads(tab) {
  const queued = loadQueue.indexOf(tab);
  if (queued !== -1) loadQueue.splice(queued, 1);
  tab.queuedLoad = null;
  releaseLoadSlot(tab);
}

function destroyView(view) {
  if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
  // A view has no page left once that page has closed itself.
  if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close();
}

function destroyTab(tab) {
  stopOTPWatch(tab.id); // stop any OTP poll bound to this tab
  if (tab.playbookRunId) stopPlaybook(tab.playbookRunId); // don't strand a running playbook's state + its view
  clearTimer(tab);
  forgetLoads(tab);
  destroyView(tab.view);
}

// Last-closed stack for Cmd+Shift+T. Captured just before destroyTab runs so we have the url,
// profile, color, note, and watchPattern. 20-entry bounded.
const recentlyClosed = [];
function captureClosedTab(tab) {
  const url = tab.view?.webContents?.getURL?.() || tab.lastURL || '';
  if (!url || !/^https?:/i.test(url)) return;
  recentlyClosed.push({
    url, profileId: tab.profileId || null, color: tab.color || null,
    note: tab.note || '', watchPattern: tab.watchPattern || null, at: Date.now(),
  });
  if (recentlyClosed.length > 20) recentlyClosed.shift();
}
function reopenLastClosedTab() {
  const entry = recentlyClosed.pop();
  if (!entry) { notify('No recently closed tabs to reopen.'); return; }
  const tab = createTab({ url: entry.url, profileId: entry.profileId, select: true });
  if (entry.color) tab.color = entry.color;
  if (entry.note) setNote(tab, entry.note);
  if (entry.watchPattern) tab.watchPattern = entry.watchPattern;
  sendState();
}

function closeTab(tab, { force = false } = {}) {
  const index = tabs.indexOf(tab);
  if (index === -1) return;
  if (tab.pinned && !force) {
    notify('Unpin this tab first (right-click → Unpin Tab) before closing.');
    return;
  }
  captureClosedTab(tab);
  tabs.splice(index, 1);
  destroyTab(tab);
  releasePartition(tab.partition);
  // Drop empty groups so stale chips don't linger in the strip.
  if (tab.groupId && !tabs.some((t) => t.groupId === tab.groupId)) {
    groups = groups.filter((g) => g.id !== tab.groupId);
  }
  if (tabs.length === 0) {
    createTab({ profileId: accountForTab() });
    return;
  }
  if (selectedId === tab.id) selectTab((tabs[index] ?? tabs[tabs.length - 1]).id);
  else sendState();
}

/** Copies get their own session but keep the page, color and profile (and so the profile's proxy). */
function duplicateTab(tab) {
  const copy = createTab({ url: intendedURL(tab), after: tab, select: false, profileId: tab.profileId });
  copy.color = tab.color;
  selectTab(copy.id);
}

/** Gives every tab that shares this tab's session (popups, or all tabs of a profile) a new proxy; cookies are kept. */
async function setSessionProxy(tab, proxy, { reload }) {
  for (const t of tabs) {
    if (t.partition === tab.partition) {
      t.proxy = proxy;
      t.authAttempts = 0;
    }
  }
  const entry = profileSessionFor(tab.partition);
  if (entry) entry.proxy = proxy;
  try {
    await applyProxy(tab.view.webContents.session, proxy);
    await Promise.all(tabs.filter((t) => t.partition === tab.partition).map((t) => preparePageClock(t)));
    if (reload) reloadTab(tab);
  } catch (error) {
    tab.error = `Proxy switch failed: ${error.message}`;
  }
  sendState();
}

/**
 * Burn: a brand-new session (fresh cookies) on the pool's next IP, reloading the same page. A profile's
 * session is the profile's identity, so burning a profile tab only moves that session to a new IP.
 */
async function burnIP(tab) {
  if (!perTabProxies() || !tabs.includes(tab)) return;
  const accountEntry = profileSessionFor(tab.partition);
  if (accountEntry) {
    const profile = findProfile(accountEntry.profileId);
    if (!profile) return;
    const next = nextAccountProxy(profile, accountEntry.proxy, tab.region);
    if (next.error) return notify(next.error);
    accountEntry.proxyInfo = next;
    return setSessionProxy(tab, next.proxy, { reload: true });
  }
  const url = intendedURL(tab);
  tab.pendingURL = null;
  const oldView = tab.view;
  const oldPartition = tab.partition;

  tab.partition = newPartition();
  tab.proxy = pool.next(tab.region);
  tab.authAttempts = 0;
  tab.error = null;
  tab.view = createView(tab);
  if (tab.id === selectedId) showSelected();
  destroyView(oldView);
  releasePartition(oldPartition);
  await loadWhenReady(tab, applyProxy(tab.view.webContents.session, tab.proxy), url);
}

function burnAll() {
  return Promise.all(tabs.filter((t, i) => tabs.findIndex((o) => o.partition === t.partition) === i).map(burnIP));
}

/** Switch To Proxy: moves a tab between the local IP and a proxy without reloading or losing its session. */
function toggleProxy(tab) {
  if (!perTabProxies()) return;
  const entry = profileSessionFor(tab.partition);
  const profile = entry && findProfile(entry.profileId);
  if (profile) {
    entry.proxyInfo = tab.proxy ? { proxy: null, kind: 'direct' } : accountProxy(profile, tab.region);
    return setSessionProxy(tab, entry.proxyInfo.proxy, { reload: false });
  }
  return setSessionProxy(tab, tab.proxy ? null : pool.next(tab.region), { reload: false });
}

/** Switch Between Regions: picks a proxy in the region and reloads; tabs on the local IP just remember it. */
function setRegion(tab, region) {
  if (!perTabProxies() || !pool.regions.includes(region)) return;
  for (const t of tabs) if (t.partition === tab.partition) t.region = region;
  const entry = profileSessionFor(tab.partition);
  if (entry) entry.region = region;
  if (!tab.proxy) return sendState();
  const profile = entry && findProfile(entry.profileId);
  if (profile) {
    const proxy = pinPoolProxy(profile, region);
    if (!proxy) return notify(`No proxy in ${region.toUpperCase()} is free for ${profile.profile}.`);
    entry.proxyInfo = { proxy, kind: 'pinned' };
    return setSessionProxy(tab, proxy, { reload: true });
  }
  return setSessionProxy(tab, pool.next(region), { reload: true });
}

/** Moves a tab into another session by swapping its view, then loads `url` (default: the page it was on) there. */
async function moveTabToSession(tab, { partition, proxy, region, ready }, url = null) {
  url ??= intendedURL(tab);
  const oldView = tab.view;
  const oldPartition = tab.partition;
  Object.assign(tab, { partition, proxy, region, pendingURL: null, authAttempts: 0, error: null });
  tab.view = createView(tab);
  if (tab.id === selectedId) showSelected();
  destroyView(oldView);
  releasePartition(oldPartition);
  await loadWhenReady(tab, ready, url);
}

/**
 * Assigns a profile to a tab by moving the tab into that profile's own session, so it sees the profile's
 * cookies and logins and uses its IP. Removing the profile gives the tab a fresh private session.
 */
function setProfile(tab, profileId, { force = false, url = null } = {}) {
  const profile = findProfile(profileId);
  if ((profile?.id ?? null) === tab.profileId || mode !== 'browser') {
    if (url && mode === 'browser') loadInTab(tab, url);
    return;
  }
  // Groups never mix: only the active group's accounts go on tabs.
  if (profile && !force && !inActiveGroup(profile)) {
    notify(hasActiveGroup()
      ? `${profile.profile} is in ${groupName(groupKeyOf(profile))}; this session works in ${groupName(settings.activeGroup)}. Restart TabSolo to use another group.`
      : 'Choose the group you are working in first (the group button in the toolbar).');
    return;
  }
  tab.profileId = profile?.id ?? null;
  if (profile) return moveTabToSession(tab, ensureProfileSession(profile), url);
  if (config.isolation === 'shared') {
    return moveTabToSession(tab, { partition: SHARED_PARTITION, proxy: sharedProxy, region: tab.region, ready: Promise.resolve() }, url);
  }
  const partition = newPartition();
  const proxy = config.startDirect ? null : pool.next(tab.region);
  return moveTabToSession(tab, { partition, proxy, region: tab.region, ready: applyProxy(session.fromPartition(partition), proxy) }, url);
}

/** Bulk-safe cookie wipe: for the given tab ids, dedupe by partition, wipe each distinct session
 * once, then force an immediate reload on every selected tab so background tabs don't display
 * stale "logged in" DOM. Used by the toolbar's Clear button and the right-click bulk entry. */
async function clearCookiesOnTabs(tabIds) {
  if (!Array.isArray(tabIds) || tabIds.length === 0) return 0;
  const targets = tabIds.map((id) => tabs.find((t) => t.id === id)).filter(Boolean);
  if (targets.length === 0) return 0;
  // Bulk cookie-wipe signs out every selected account, so confirm first — the same guard the
  // single-tab Clear has. Returns null (not 0) on cancel so the caller skips its "cleared" notice.
  if (win) {
    const plural = targets.length === 1 ? '' : 's';
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [`Clear ${targets.length} tab${plural}`, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `Clear cookies and saved logins on ${targets.length} tab${plural}?`,
      detail: 'Deletes the cookies, site storage, cache and saved logins for every selected tab — and any other tab sharing the same account — then reloads them. Those accounts get signed out.',
    });
    if (response !== 0) return null;
  }
  const seenPartition = new Set();
  const failedPartitions = new Set();
  for (const t of targets) {
    if (seenPartition.has(t.partition)) continue;
    seenPartition.add(t.partition);
    try { stopTab(t); await wipeSession(t.view.webContents.session); }
    catch { failedPartitions.add(t.partition); }
  }
  for (const t of targets) {
    const contents = t.view?.webContents;
    if (!contents || contents.isDestroyed()) continue;
    try {
      const url = contents.getURL() || t.lastURL;
      if (url) contents.loadURL(url).catch(() => {});
    } catch {}
  }
  sendState();
  // Report truthfully: a swallowed wipe failure used to still say "Cleared N" while the account was
  // still signed in. Notify here (not the caller) so the partial-failure wording isn't overwritten.
  const cleared = targets.filter((t) => !failedPartitions.has(t.partition)).length;
  if (failedPartitions.size > 0) {
    notify(`Cleared cookies on ${cleared} tab${cleared === 1 ? '' : 's'}; ${failedPartitions.size} session${failedPartitions.size === 1 ? '' : 's'} could not be cleared and may still be signed in.`);
  } else {
    notify(`Cleared cookies on ${cleared} tab${cleared === 1 ? '' : 's'}.`);
  }
  return cleared;
}

/** Wipes a tab's session cookies/storage and reloads. If the tab belongs to a profile every other
 * tab under that same profile also reloads (they share the session). Works on standalone tabs too
 * so bulk "clear cookies" is useful even for non-profile tabs. */
async function clearProfileCookies(tab) {
  if (!tabs.includes(tab)) return;
  const sharing = tabs.filter((t) => t.partition === tab.partition);
  for (const t of sharing) stopTab(t);
  try { await wipeSession(tab.view.webContents.session); } catch {}
  for (const t of sharing) reloadTab(t);
  sendState();
}

/** Stops a tab's page and anything waiting to load in it, so nothing writes cookies back meanwhile. */
function stopTab(tab) {
  tab.gate = null;
  forgetLoads(tab);
  if (!tab.view.webContents.isDestroyed()) tab.view.webContents.stop();
}

/** Everything a site has stored in the session: cookies, storage, caches, service workers, logins, connections. */
/** Clear all: every saved session (accounts, shared, Google Sheets, leftovers on disk), then reloads open tabs. */
async function clearAllBrowsingData() {
  if (!win) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['Clear everything', 'Cancel'], defaultId: 1, cancelId: 1,
    message: 'Clear every session and cookie?',
    detail: 'Deletes cookies, site storage, cache and saved logins for every account, every open tab, and the Google Sheets sign-in. Profiles stay. Every account gets signed out.',
  });
  if (response !== 0) return;
  for (const t of tabs) stopTab(t);
  const dir = path.join(app.getPath('userData'), 'Partitions');
  let onDisk = [];
  try { onDisk = await fs.promises.readdir(dir); } catch {}
  const partitions = new Set([
    SHARED_PARTITION,
    SHEETS_PARTITION,
    ...profiles.map((p) => profilePartition(p.id)),
    ...tabs.map((t) => t.partition),
    ...onDisk.map((name) => `persist:${name}`),
  ]);
  const results = await Promise.allSettled([
    wipeSession(session.defaultSession),
    ...[...partitions].map((p) => wipeSession(session.fromPartition(p))),
  ]);
  for (const t of tabs) reloadTab(t);
  sendState();
  const failed = results.filter((r) => r.status === 'rejected').length;
  notify(failed ? `Cleared sessions; ${failed} could not be cleared.` : 'Cleared every session and cookie.');
}

async function wipeSession(ses) {
  await ses.clearStorageData();
  await Promise.all([
    ses.clearCache(), ses.clearAuthCache(), ses.clearHostResolverCache(), ses.clearCodeCaches({}).catch(() => {}),
  ]);
  await ses.closeAllConnections();
}

/**
 * Deletes saved sessions on disk that no account uses any more: deleted accounts' and the ones Clear all
 * replaced. A folder Windows still has open is removed on the next start.
 */
async function removeOrphanPartitions() {
  const dir = path.join(app.getPath('userData'), 'Partitions');
  const known = new Set(profiles.map((p) => profilePartition(p.id).replace('persist:', '')));
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  // Strict UUID shape so a manual backup like `profile-backup-oct30` isn't deleted by accident.
  const generated = /^profile-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-[0-9a-f]+)?$/i;
  await Promise.all(entries
    .filter((name) => generated.test(name) && !known.has(name))
    .map((name) => fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {})));
}

// A tab that may be holding seats, guessed from its address alone: the page itself is never read.
// shortcut: knows only these checkout words, so a site that names its cart otherwise gets no warning; add its word here.
const CART_ADDRESS = /checkout|\/(cart|basket|purchase|payment)\b/i;
function mayHoldSeats(tab) {
  if (tab.error) return false; // a page that never loaded holds nothing
  try { const { host, pathname } = new URL(intendedURL(tab)); return CART_ADDRESS.test(host + pathname); } catch { return false; } // no page yet, or its view is gone
}

/** Asks before tabs move to a new IP when one of them may hold seats, and always before several are cleared. */
async function okToSwitchIP(list, clear = false) {
  if (!clear && !perTabProxies()) return true; // nothing will switch, so there is nothing to ask
  const held = list.filter(mayHoldSeats).length;
  if (!win || (!held && !clear)) return true;
  const many = list.length > 1;
  const onCart = held ? `${many ? `${held} of them ${held === 1 ? 'is' : 'are'}` : 'This tab is'} on a cart or checkout page. Seats held there can be lost.` : '';
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [clear ? 'Clear tabs' : 'New IP', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: clear ? `Clear ${list.length} tabs and give them new IPs?` : `Switch ${many ? `${list.length} tabs` : 'this tab'} to a new IP?`,
    detail: [onCart, clear
      ? 'Deletes the cookies, site storage, cache and saved logins these tabs use, assigns new IPs from the pool, and reloads. Their accounts are signed out. Other accounts aren’t touched.'
      : `${many ? 'Each tab' : 'The tab'} reloads on its new IP.`].filter(Boolean).join('\n\n'),
  });
  return response === 0;
}

async function confirmHardReset() {
  if (mode !== 'browser' || !win) return;
  const tab = selectedTab();
  if (!tab) return;
  const shared = tabs.filter((t) => t !== tab && t.partition === tab.partition).length;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Clear this tab', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Clear this tab’s cookies and switch its IP?',
    detail: (mayHoldSeats(tab) ? 'This tab is on a cart or checkout page. Seats held there are lost.\n\n' : '') + (shared > 0
      ? `This account is open in ${shared + 1} tabs that share one login and IP, so all of them are signed out, moved to a new IP from the pool, and reloaded. Other accounts aren’t touched.`
      : 'Deletes the cookies, site storage, cache and saved logins used by this tab, assigns a new IP from the pool, and reloads the page. Other tabs and other accounts aren’t touched.'),
  });
  if (response === 0) await clearThisTab(tab);
}

/**
 * Per-tab reset — the toolbar's "Clear tab" button. Flow:
 *   1. Wipe the session's cookies, storage, cache, service workers.
 *   2. Burn its IP from the pool.
 *   3. Navigate to the profile's home URL (or the global start URL when no profile) — never back to
 *      the page the user was on, since the point of "Clear" is to start fresh.
 */
async function clearThisTab(tab) {
  if (!tabs.includes(tab)) return;
  const contents = tab.view?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const home = findProfile(tab.profileId)?.url || config.startURL || 'about:blank';
  // Drop any live order attached to this tab — otherwise the next TM page re-fires the seat-match
  // overlay for an order the user just reset.
  tabOrderPayload.delete(tab);
  stopTab(tab);
  try { await wipeSession(contents.session); } catch {}
  if (perTabProxies()) {
    // burnIP navigates to the intended URL; set it to the home first so burn lands there, not on
    // the page we're clearing away from.
    tab.pendingURL = home;
    tab.lastURL = home;
    try { await burnIP(tab); } catch {}
  }
  // Always navigate to home at the end — covers the non-perTab-proxies case and reasserts if
  // burnIP's load raced the wipe.
  tab.view.webContents.loadURL(home).catch(() => {});
  // The wipe/burn above hit the whole profile partition, so every other tab on this account was
  // signed out and moved to the new IP too — reload them so they don't show stale "logged in" pages.
  for (const other of tabs) {
    if (other !== tab && other.partition === tab.partition) reloadTab(other);
  }
}

/** Spreads the chosen profiles over all tabs in order; `repeat` cycles them until every tab has one. */
function assignProfiles({ profileIds = [], repeat = false } = {}) {
  const valid = profileIds.filter((id) => inActiveGroup(findProfile(id)));
  return Promise.all(planAssignments(tabs.map((t) => t.id), valid, repeat).map(([tabId, profileId]) => {
    const tab = tabs.find((t) => t.id === tabId);
    return tab && setProfile(tab, profileId);
  }));
}

/**
 * Opens the given Google Sheets URL in a dedicated persistent tab (no proxy), where the user signs in to
 * Google the way they would in any browser. Reuses the existing sheets tab when one is already open.
 */
function openSheetTab(input) {
  if (mode !== 'browser') return { error: 'Start a browsing session first.' };
  const info = parseSheetURL(input);
  if (!info) return { error: 'That does not look like a Google Sheets URL.' };
  const existing = tabs.find((t) => t.partition === SHEETS_PARTITION);
  if (existing) {
    loadInTab(existing, viewURL(info));
    selectTab(existing.id);
    return { ok: true, tabId: existing.id };
  }
  const tab = createTab({ url: viewURL(info), fixedPartition: SHEETS_PARTITION, select: true });
  return { ok: true, tabId: tab.id };
}

/**
 * Reads a Google Sheet and imports it as profiles. The fetch runs in the main process using the sheet
 * session's cookies, so a private sheet works as long as the user has signed in to Google in the sheet
 * tab at any point; a published sheet needs no sign-in at all.
 */
async function importFromSheetURL(input) {
  const info = parseSheetURL(input);
  if (!info) return { error: 'That does not look like a Google Sheets URL.' };
  const sheetUrl = viewURL(info);
  const sheetSession = session.fromPartition(SHEETS_PARTITION);
  stealthifySession(sheetSession);
  const signIn = { error: 'Sign in to Google in the sheet tab, then click Import again.', needsSignIn: true, sheetUrl };

  /** One sheet's CSV, or { error }. */
  const readCSV = async (gid) => {
    const response = await sheetSession.fetch(csvExportURL({ ...info, gid }), { credentials: 'include', redirect: 'follow' });
    if (!info.published && /accounts\.google\.com/.test(response.url)) return signIn;
    if (response.status === 401 || response.status === 403) {
      return {
        error: info.published
          ? 'The sheet is not published to the web, or publication was turned off.'
          : 'Google refused the request. Share the sheet with the account signed in to the sheet tab.',
        needsSignIn: !info.published, sheetUrl,
      };
    }
    if (!response.ok) return { error: `Google returned HTTP ${response.status}.` };
    const csv = await response.text();
    if (!csv || !csv.trim()) return { csv: '' };
    // Google returns a sign-in HTML page in some private-sheet cases without a redirect; detect that.
    if (/^\s*<!doctype html/i.test(csv) || csv.includes('<html')) return signIn;
    return { csv };
  };

  try {
    // Every sheet in the workbook is imported; each one is a group (its Group column, else the sheet's name).
    let sheets = [];
    try {
      const page = await sheetSession.fetch(sheetListURL(info), { credentials: 'include', redirect: 'follow' });
      if (page.ok && !/accounts\.google\.com/.test(page.url)) sheets = parseSheetList(await page.text());
    } catch {
      // Fall back to the single sheet the link points at.
    }
    if (sheets.length <= 1) {
      const one = await readCSV(info.gid);
      if (one.error) return one;
      if (!one.csv) return { error: 'The sheet is empty.' };
      const result = await importProfilesText(one.csv);
      return { ...result, error: result.imported === 0 ? (result.errors[0] ?? 'No profiles found in the sheet.') : null };
    }

    const imported = [];
    const errors = [];
    const summary = [];
    const recognised = {};
    for (const sheet of sheets) {
      const one = await readCSV(sheet.gid);
      if (one.error) return one;
      const parsed = one.csv ? parseProfilesCSV(one.csv, { defaultGroup: sheet.name }) : { profiles: [], errors: [] };
      imported.push(...parsed.profiles);
      errors.push(...parsed.errors.map((e) => `${sheet.name}: ${e}`));
      Object.assign(recognised, parsed.recognised ?? {});
      const groups = [...new Set(parsed.profiles.map((p) => p.group).filter((g) => g && g !== sheet.name))];
      const skipped = parsed.errors.filter((e) => /are required/.test(e)).length;
      const withCvv = parsed.profiles.filter((p) => p.cards.some((c) => c.cvv)).length;
      summary.push(`${sheet.name}${groups.length ? ` → ${groups.join(', ')}` : ''}: ${parsed.profiles.length} account(s), ${withCvv} with a card/CVV${skipped ? `; ${skipped} empty slot(s) skipped (no Name/Email yet)` : ''}`);
    }
    const notes = mergeProfiles(imported);
    if (imported.length > 0) await saveProfiles();
    return {
      imported: imported.length, total: profiles.length, sheets: summary, notes,
      errors: errors.filter((e) => !/are required/.test(e)).slice(0, 20),
      recognised: Object.entries(recognised).map(([header, field]) => `${header} → ${field}`),
      ignored: [],
      error: imported.length === 0 ? 'No profiles found in any sheet.' : null,
    };
  } catch (error) {
    return { error: `Could not read the sheet: ${error.message}.` };
  }
}

/**
 * Fills the visible form in every frame of the tab from its profile. Runs only when the user asks for it
 * and never submits anything.
 */
/** Walks a JSON structure looking for the first string/number value whose key matches `keys`. */
function pickStringFromJSON(data, keys) {
  const lowered = keys.map((k) => k.toLowerCase());
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) { const found = walk(item); if (found) return found; }
      return null;
    }
    if (value && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) {
        if (lowered.includes(key.toLowerCase()) && (typeof nested === 'string' || typeof nested === 'number')) {
          const str = String(nested).trim();
          if (str) return str;
        }
      }
      for (const nested of Object.values(value)) { const found = walk(nested); if (found) return found; }
    }
    return null;
  };
  return walk(data);
}

/**
 * Fetches a value from a user-configured URL. Returns { value, error } so callers can either take the
 * value (autofill) or show the error (Get OTP button). For password mode: looks for a password-like
 * key in JSON, else returns the first non-blank line. For OTP mode: extracts a 4–8 digit sequence.
 */
async function fetchSyncValue(url, authHeader, mode) {
  if (!url) return { value: '' };
  let host = '';
  let protocol = '';
  try {
    const parsed = new URL(url);
    host = parsed.host;
    protocol = parsed.protocol;
  } catch {}
  // Scheme allowlist: a hostile sheet row with `file:///…/Login Data` would otherwise be read
  // into the current tab's password field (and the OTP clipboard) via net.fetch.
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { value: '', error: 'Password/OTP URL must use http(s).' };
  }
  try {
    const headers = { Accept: 'application/json, text/plain, */*' };
    if (authHeader) headers.Authorization = authHeader;
    const response = await net.fetch(url, { headers, redirect: 'follow' });
    if (!response.ok) return { value: '', error: `HTTP ${response.status} from ${host}` };
    const text = (await response.text()).trim();
    if (!text) return { value: '', error: `${host} returned an empty body` };
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (mode === 'otp') {
      const haystack = data ? JSON.stringify(data) : text;
      const contextual = haystack.match(/(?:code|otp|pin|password)[^0-9]{0,8}(\d{4,8})/i);
      if (contextual) return { value: contextual[1] };
      const six = haystack.match(/\b\d{6}\b/);
      if (six) return { value: six[0] };
      const any = haystack.match(/\b\d{4,8}\b/);
      if (any) return { value: any[0] };
      return { value: '', error: `No digits found in response (preview: ${text.slice(0, 80).replace(/\s+/g, ' ')})` };
    }
    if (data) {
      const picked = pickStringFromJSON(data, ['password', 'pass', 'pwd', 'secret', 'value']);
      if (picked) return { value: picked };
    }
    const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return firstLine ? { value: firstLine } : { value: '', error: `No usable value in response from ${host}` };
  } catch (error) {
    return { value: '', error: `${host || 'request'} failed: ${error.message}` };
  }
}

/** Diagnoses every sync source for the tab's profile — reports what was tried and what came back. */
async function diagnoseSync(tab) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { error: 'Assign a profile to this tab first.' };
  const tabUrl = tab.view.webContents.getURL();
  const lines = [`Profile: ${profile.profile}`];
  lines.push(`Tab URL: ${tabUrl || '(blank)'}`);

  // Report what the profile actually has — makes it obvious when a required field is missing.
  const have = [];
  if (profile.textChestKey) have.push(`TextChest key (${profile.textChestKey.length} chars)`);
  if (profile.smsNumber) have.push(`SMS Number ${profile.smsNumber.replace(/\D/g, '')}`);
  if (profile.passwordUrl) have.push(`password URL ${new URL(profile.passwordUrl).host}`);
  if (profile.otpUrl) have.push(`OTP URL ${new URL(profile.otpUrl).host}`);
  for (const col of (profile.resolvers ?? [])) {
    have.push(`Site:${col.site} → ${col.entries.map((e) => `${e.field}=${e.resolver}`).join(', ')}`);
  }
  lines.push(`Profile has: ${have.length ? have.join('; ') : '(nothing sync-related)'}`);

  if (profile.textChestKey && !profile.smsNumber) {
    lines.push('  ✗ TextChest key is saved but SMS Number is missing — add an SMS Number column.');
  }

  const resolved = await resolveForTab(profile, tabUrl);
  for (const [field, value] of Object.entries(resolved.values)) {
    const masked = String(value).length > 2 ? `${value[0]}${'•'.repeat(Math.max(0, String(value).length - 2))}${value[String(value).length - 1]}` : '••';
    lines.push(`  ✓ ${field}: ${masked}`);
  }
  // Full error text (now carrying the exact URL the TextChest fetch hit).
  for (const err of resolved.errors) lines.push(`  ✗ ${err}`);
  if (profile.passwordUrl) {
    const r = await fetchSyncValue(profile.passwordUrl, profile.passwordAuth, 'password');
    lines.push(r.value ? `  ✓ password URL: got a value` : `  ✗ password URL: ${r.error}`);
  }
  if (profile.otpUrl) {
    const r = await fetchSyncValue(profile.otpUrl, profile.otpAuth, 'otp');
    lines.push(r.value ? `  ✓ OTP URL: ${r.value}` : `  ✗ OTP URL: ${r.error}`);
  }
  if (have.length === 0) lines.push('  (This profile has no resolvers and no sync URLs.)');
  return { report: lines.join('\n') };
}

/**
 * Copies one secret of the tab's profile (password, proxy password, card number / CVV) straight
 * to the clipboard, so the value itself never reaches the window.
 */
// ---------- Encrypted clipboard tokens ----------
//
// Secrets copied from a profile (card number, CVV, expiry, password, proxy password) never go to
// the system clipboard as plaintext. They're AES-256-GCM encrypted with a per-launch session key
// and written as `TF~<base64>`. A paste listener in the stealth preload asks main to decrypt the
// token before inserting it, so pasting into a TabSolo tab shows the real value and pasting into
// any other app (another browser, Notes, Terminal, iMessage) shows unreadable gibberish.

const CLIP_PREFIX = 'TF~';
const clipboardKey = randomBytes(32);

// What a copied value may be pasted into. A card number pasted into a search box would sit there in
// plain sight, so card details only go into payment fields and passwords only into password fields.
// 'any' (one-time codes) pastes anywhere. Not a vault: a real card-number box still shows what it holds.
const PASTE_INTO = { card: ['card', 'password'], password: ['password'], any: ['card', 'password', 'other'] };

function encryptForClipboard(plain, kind = 'any') {
  const text = String(plain ?? '');
  if (!text) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', clipboardKey, iv);
  const ct = Buffer.concat([cipher.update(`${kind}\n${text}`, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return CLIP_PREFIX + Buffer.concat([iv, tag, ct]).toString('base64');
}

/** `field` is the kind of box being pasted into: 'card', 'password' or 'other'. */
function decryptFromClipboardToken(token, field) {
  if (typeof token !== 'string' || !token.startsWith(CLIP_PREFIX)) return null;
  try {
    const buf = Buffer.from(token.slice(CLIP_PREFIX.length), 'base64');
    if (buf.length < 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', clipboardKey, iv);
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const split = pt.indexOf('\n');
    return PASTE_INTO[pt.slice(0, split)]?.includes(field) ? pt.slice(split + 1) : null;
  } catch {
    return null;
  }
}

async function copySecret(tab, field) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { error: 'Assign a profile to this tab first.' };
  const key = String(field ?? '');
  let value = '';
  if (key === 'password') {
    const resolved = await resolveForTab(profile, tab.view.webContents.getURL());
    value = resolved.values.password
      || (await fetchSyncValue(profile.passwordUrl, profile.passwordAuth, 'password')).value
      || profile.password;
  } else if (key === 'proxyPassword') {
    value = tab.proxy?.password; // the proxy the tab is using
  } else if (/^card\.\d+\.(number|cvv|expiry)$/.test(key)) {
    const [, indexStr, part] = key.split('.');
    const card = profile.cards[Number(indexStr)];
    if (!card) return { error: 'Nothing saved for that field.' };
    value = part === 'expiry'
      ? (card.expMonth && card.expYear ? `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)}` : '')
      : card[part];
  } else {
    return { error: `Unknown field ${key}.` };
  }
  if (!value) return { error: 'Nothing saved for that field.' };
  clipboard.writeText(encryptForClipboard(value, key.startsWith('card.') ? 'card' : 'password'));
  return { ok: true };
}

ipcMain.handle('clipboard:decrypt', (_event, token, field) => decryptFromClipboardToken(token, field));
ipcMain.on('clipboard:decrypt-sync', (event, token, field) => {
  // The paste event handler is synchronous — it needs the plaintext inside the same JS turn to
  // swap it into the field. ipcRenderer.sendSync is the only option; keep this path cheap.
  event.returnValue = decryptFromClipboardToken(token, field) ?? '';
});

/** Fetches the latest OTP for the tab's profile (via Jancy resolver or the simpler OTP URL) and copies it. */
async function fetchOTPForTab(tab) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { error: 'Assign a profile to this tab first.' };
  const resolved = await resolveForTab(profile, tab.view.webContents.getURL());
  const resolverCode = resolved.values.smscode || resolved.values.emailcode || resolved.values.othercode;
  if (resolverCode) { clipboard.writeText(encryptForClipboard(resolverCode)); return { code: resolverCode }; }
  const urlResult = await fetchSyncValue(profile.otpUrl, profile.otpAuth, 'otp');
  if (urlResult.value) { clipboard.writeText(encryptForClipboard(urlResult.value)); return { code: urlResult.value }; }
  // Nothing worked — stitch together everything we know so the user can act on it.
  const parts = [];
  if (resolved.errors.length) parts.push(...resolved.errors);
  if (profile.otpUrl && urlResult.error) parts.push(`OTP URL: ${urlResult.error}`);
  if (!profile.otpUrl && !(profile.resolvers ?? []).length) {
    return { error: 'This profile has no OTP source. Add a Site:X smscode resolver or an OTP URL in the editor.' };
  }
  if (parts.length === 0) parts.push('No code arrived yet — trigger the SMS again and retry.');
  return { error: `OTP failed. ${parts.join(' · ')}` };
}

// ---------- Auto-OTP: watch for a fresh code and fill it straight into the page ----------
const otpWatchers = new Map(); // tabId -> timeout handle

function stopOTPWatch(tabId) {
  const timer = otpWatchers.get(tabId);
  if (timer) { clearTimeout(timer); otpWatchers.delete(tabId); }
}

/** The OTP code resolvable for the tab now, or null. With sinceTs set, TextChest only returns a
 * message newer than that (so a stale code isn't filled); otpUrl is consulted only in one-shot mode. */
async function resolveOTPCode(tab, sinceTs = 0) {
  const profile = findProfile(tab.profileId);
  if (!profile) return null;
  const resolved = await resolveForTab(profile, tab.view.webContents.getURL(), { sinceTs });
  const code = resolved.values.smscode || resolved.values.emailcode || resolved.values.othercode;
  if (code) return code;
  if (!sinceTs) {
    const urlResult = await fetchSyncValue(profile.otpUrl, profile.otpAuth, 'otp');
    if (urlResult.value) return urlResult.value;
  }
  return null;
}

/** Fills `code` into just the page's one-time-code field, across every frame. Returns how many filled. */
async function insertOTP(tab, code) {
  const profile = findProfile(tab.profileId);
  if (!profile) return 0;
  const script = buildAutofillScript(profile, null, { otp: code, otpOnly: true });
  let filled = 0;
  for (const frame of tab.view.webContents.mainFrame.framesInSubtree) {
    try { const r = await answered(frame.executeJavaScript(script)); filled += Number(r?.filled) || 0; } catch {}
  }
  return filled;
}

/**
 * Watches for the OTP to arrive and fills it into the page automatically. For a TextChest source it
 * accepts only a message from the last ~30s (so a stale code from a previous login isn't filled),
 * polling every 4s for up to 2 minutes. A non-timestamped source (OTP URL) does a single fill now.
 * Idempotent per tab; cleared on tab close.
 */
/** A code source that says when each code arrived (TextChest), so an old code is never mistaken for a new one. */
const hasTimedOTP = (profile) => Boolean(withSharedOTPKey(profile).textChestKey)
  || (profile.resolvers ?? []).some((c) => c.entries.some((e) => e.field === 'smscode' && (e.resolver === 'textchest' || e.resolver === 'textchest-async')));

/**
 * A page asking for a one-time code starts the watch by itself, so the code fills in without a click.
 * Once per page address; Auto login runs its own wait for the code.
 * shortcut: checked when a page loads or changes address, so a code box that appears later on the same
 * page is missed (the OTP button still works); watch the page itself if sites do that.
 */
async function maybeAutoOTP(tab) {
  await sleep(1500); // let the page draw its form
  if (!tabs.includes(tab) || tab.view.webContents.isDestroyed()) return;
  const profile = findProfile(tab.profileId);
  const url = tab.view.webContents.getURL();
  if (!profile || tab.loggingIn || otpWatchers.has(tab.id) || tab.otpAskedOn === url || !hasTimedOTP(profile)) return;
  if (!(await pageHasOTPField(tab)) || tab.otpAskedOn === url) return;
  tab.otpAskedOn = url;
  watchAndInsertOTP(tab).catch(() => {});
}

async function watchAndInsertOTP(tab) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { error: 'Assign a profile to this tab first.' };
  const hasTextChest = hasTimedOTP(profile);
  stopOTPWatch(tab.id);

  if (!hasTextChest) {
    // No timestamped inbox to wait on — resolve whatever's available and fill it once.
    const code = await resolveOTPCode(tab, 0);
    if (!code) return { error: 'No OTP available yet. Trigger the code, then try again.' };
    const filled = await insertOTP(tab, code);
    clipboard.writeText(encryptForClipboard(code));
    return filled > 0 ? { code } : { code, error: `OTP ${code} copied — no code field found on the page.` };
  }

  const sinceTs = Date.now() - 30_000; // a code that landed just before the click still counts; older ones don't
  const deadline = Date.now() + 120_000;
  notify('Watching for the OTP — it will fill into the page as soon as it arrives.');
  const tick = async () => {
    if (!tabs.includes(tab) || tab.view.webContents.isDestroyed()) return stopOTPWatch(tab.id);
    let code = null;
    try { code = await resolveOTPCode(tab, sinceTs); } catch {}
    if (code) {
      stopOTPWatch(tab.id);
      const filled = await insertOTP(tab, code);
      clipboard.writeText(encryptForClipboard(code));
      notify(filled > 0 ? `OTP filled in (${code}).` : `OTP ${code} ready and copied — no code field on the page.`);
      return;
    }
    if (Date.now() >= deadline) { stopOTPWatch(tab.id); notify('No OTP arrived within 2 minutes. Trigger it again and retry.'); return; }
    otpWatchers.set(tab.id, setTimeout(tick, 4000));
  };
  otpWatchers.set(tab.id, setTimeout(tick, 0)); // check immediately, then poll
  return { watching: true };
}

async function autofill(tab, cardIndex = 0) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { filled: 0, error: 'Assign a profile to this tab first.' };
  const tabUrl = tab.view.webContents.getURL();
  // Resolve Jancy-style Site:X columns, and (as a fallback) the simpler passwordUrl / otpUrl sync.
  const [resolved, syncPassword, syncOtp] = await Promise.all([
    resolveForTab(profile, tabUrl),
    fetchSyncValue(profile.passwordUrl, profile.passwordAuth, 'password'),
    fetchSyncValue(profile.otpUrl, profile.otpAuth, 'otp'),
  ]);
  // Collect every sync error so autofill can surface them in one place if nothing filled.
  const syncErrors = [...resolved.errors];
  if (profile.passwordUrl && !syncPassword.value && syncPassword.error) syncErrors.push(`password: ${syncPassword.error}`);
  if (profile.otpUrl && !syncOtp.value && syncOtp.error) syncErrors.push(`otp: ${syncOtp.error}`);
  const extras = {
    password: resolved.values.password || syncPassword.value || profile.password,
    otp: resolved.values.smscode || resolved.values.emailcode || resolved.values.othercode || syncOtp.value,
  };
  // Which of the profile's cards the page is showing (e.g. "Visa ending in 4242" above a CVV box
  // that lives in a payment iframe), so the CVV that gets filled belongs to that card.
  if (profile.cards.length > 0) {
    try {
      const shown = await answered(tab.view.webContents.mainFrame.executeJavaScript(buildCardDigitsScript()));
      extras.cardHintLast4 = chooseShownCard(shown, profile.cards);
    } catch {}
  }
  const card = profile.cards[Number(cardIndex) || 0] ?? null;
  const script = buildAutofillScript(profile, card, extras);
  const totals = { filled: 0, matched: 0, visible: 0, skipped: 0, iframes: 0, unreachableFrames: 0 };
  const contents = tab.view.webContents;
  const frames = [...contents.mainFrame.framesInSubtree];
  for (const frame of frames) {
    try {
      // The top page's text fields are only listed here and typed with real keys below.
      // shortcut: fields inside embedded frames are still set by script, type them too if sites flag it.
      const part = settings.humanInput && frame === contents.mainFrame
        ? await inHumanWorld(contents, buildAutofillScript(profile, card, { ...extras, human: true }))
        : await answered(frame.executeJavaScript(script));
      if (part && typeof part === 'object') {
        totals.filled += Number(part.filled) || 0;
        totals.matched += Number(part.matched) || 0;
        totals.visible += Number(part.visible) || 0;
        totals.skipped += Number(part.skipped) || 0;
        totals.iframes += Number(part.iframes) || 0;
        if (part.cvvCard) totals.cvvCard = part.cvvCard;
        if (part.cvvMismatch) totals.cvvMismatch = part.cvvMismatch;
      } else {
        totals.filled += Number(part) || 0;
      }
    } catch (error) {
      // Frame refused the script — most commonly a cross-origin iframe (payment widgets, OAuth,
      // CAPTCHA). We can't fill those; just note the count so we can tell the user why.
      if (frame === contents.mainFrame && error?.message === PAGE_SILENT) totals.silent = true;
      else totals.unreachableFrames++;
    }
  }
  if (settings.humanInput) await typePlanned(tab);
  let error = null;
  if (totals.filled === 0) {
    if (syncErrors.length > 0) error = `Sync issues: ${syncErrors.join('; ')}.`;
    else if (totals.silent) error = 'The page is still loading or has stopped responding. Wait for it to finish, or reload it, then try again.';
    else if (totals.unreachableFrames > 0 || totals.iframes > 0) {
      error = `This page's form appears to be inside an embedded frame (${totals.iframes + totals.unreachableFrames} on this page) — payment widgets like Stripe and 3-D-Secure gateways don't allow autofill from outside. Fill it by hand this time.`;
    }
    else if (totals.visible === 0) error = 'No form fields are visible on this page.';
    else if (totals.matched === 0) error = `None of the ${totals.visible} fields matched a profile value — check the fields' names/labels.`;
    else if (totals.skipped > 0) error = `${totals.skipped} field(s) were already filled; nothing new to fill.`;
    else error = 'No profile value was available for the matching fields.';
  } else if (syncErrors.length > 0) {
    error = `Filled ${totals.filled}, but: ${syncErrors.join('; ')}.`;
  }
  if (totals.cvvMismatch && !totals.cvvCard) {
    const note = `The page shows card •••• ${totals.cvvMismatch}, which isn't on this profile, so the CVV was left empty.`;
    error = error ? `${error} ${note}` : `Filled ${totals.filled} field(s). ${note}`;
  }
  return { filled: totals.filled, error, cvvCard: totals.cvvCard ?? null, cvvMismatch: totals.cvvCard ? null : (totals.cvvMismatch ?? null) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Human input ----------
//
// Autofill and the bulk shortcuts used to set field values and call button.click() from a script. A
// site sees that as untrusted events with no key presses and no pointer, on pages that are hidden, on
// every selected tab in the same millisecond: exactly what bot detection looks for. So the top page is
// driven with real mouse clicks through Chromium and each value goes in the way a paste does, one tab
// at a time and shown while it works, with a person's uneven pace.

const between = (min, max) => min + Math.random() * (max - min);
// An isolated world: the lists of fields to type into live there, where page scripts can't see them.
const HUMAN_WORLD = 7301;
const inHumanWorld = (contents, code) => answered(contents.executeJavaScriptInIsolatedWorld(HUMAN_WORLD, [{ code }]));
// A script call into a frame never settles when the page navigates or its process dies mid-call. One
// such call used to hold the turn queue below forever: autofill then did nothing on any tab until a restart.
const PAGE_SILENT = 'The page did not answer.';
const answered = (call, ms = 10000) => Promise.race([call, new Promise((_, reject) => setTimeout(reject, ms, new Error(PAGE_SILENT)))]);

/** Moves the pointer to a spot inside `rect` (page coordinates) along an eased, slightly shaky path. */
async function pointAt(tab, rect) {
  const contents = tab.view.webContents;
  const zoom = contents.getZoomFactor();
  const to = { x: (rect.x + rect.width * between(0.3, 0.7)) * zoom, y: (rect.y + rect.height * between(0.35, 0.65)) * zoom };
  const from = tab.pointer ?? { x: between(40, 400), y: between(60, 300) };
  const steps = Math.round(between(9, 18));
  for (let i = 1; i <= steps; i++) {
    const eased = (i / steps) ** 2 * (3 - 2 * (i / steps));
    const jitter = i < steps ? between(-1.5, 1.5) : 0;
    contents.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + (to.x - from.x) * eased + jitter), y: Math.round(from.y + (to.y - from.y) * eased + jitter) });
    await sleep(between(8, 22));
  }
  tab.pointer = to;
  return { x: Math.round(to.x), y: Math.round(to.y) };
}

async function pressAt(tab, rect) {
  const contents = tab.view.webContents;
  const point = await pointAt(tab, rect);
  await sleep(between(60, 180));
  contents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
  await sleep(between(45, 110));
  contents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
}

/** Clicks into each field the autofill script listed and puts its value in at once, as a paste does. */
async function typePlanned(tab) {
  const contents = tab.view.webContents;
  for (let index = 0; index < 60; index++) {
    if (!tabs.includes(tab) || contents.isDestroyed()) return;
    try {
      const where = await inHumanWorld(contents, buildInputStepScript('where', index));
      if (where === 'end') return;
      if (where) await pressAt(tab, where);
      const text = await inHumanWorld(contents, buildInputStepScript('ready', index));
      if (typeof text !== 'string') continue; // the field left the page
      await sleep(between(60, 160));
      // Typing key by key took a few seconds a field; a paste is what a person with a password manager does.
      await answered(contents.insertText(text));
      await inHumanWorld(contents, buildInputStepScript('check', index));
      await sleep(between(120, 320));
    } catch { return; } // the page navigated away mid-form
  }
}

// One tab at a time: its page is shown and focused while it is filled, as it would be for a person,
// and the next tab starts after an uneven pause. Also what keeps N selected tabs from acting at once.
let humanTurn = Promise.resolve();
function inTurn(tab, work) {
  if (!settings.humanInput) return work(); // Settings → Browsing: instant, every tab at once
  const run = humanTurn.then(async () => {
    if (!tabs.includes(tab)) return { error: 'Tab closed.' };
    if (selectedId !== tab.id) { selectTab(tab.id); await sleep(between(300, 800)); }
    try { tab.view.webContents.focus(); } catch {}
    return work();
  });
  // Whatever else gets stuck in a turn (a sync URL that never answers), the next tab still gets its go.
  humanTurn = Promise.race([run.catch(() => {}), sleep(180000)]).then(() => sleep(between(900, 2600)));
  return run;
}

// Spaces out page loads that are asked for together (Go home on many selected tabs), so a group of
// accounts doesn't hit a site in the same instant. A single call still runs at once.
let spacedUntil = 0;
function spaced(tab, action) {
  if (!settings.humanInput) return action(tab);
  const wait = Math.max(0, spacedUntil - Date.now());
  spacedUntil = Date.now() + wait + between(500, 1600);
  setTimeout(() => { if (tabs.includes(tab)) action(tab); }, wait);
}
/** Expands an "Add new address/card" collapse OR clicks the primary action button on this page. */
async function submitForm(tab) {
  const script = buildSubmitScript();
  const contents = tab.view.webContents;
  for (const frame of contents.mainFrame.framesInSubtree) {
    try {
      let result;
      if (settings.humanInput && frame === contents.mainFrame) {
        // Finds the button without touching it, then presses it with a real mouse click.
        result = await inHumanWorld(contents, buildSubmitScript(true));
        if (result?.expanded || result?.submitted) {
          const where = await inHumanWorld(contents, buildInputStepScript('where'));
          if (where && where !== 'end') await pressAt(tab, where);
          else result = await answered(frame.executeJavaScript(script)); // off-screen or zero-size: press it by script
        }
      } else {
        result = await answered(frame.executeJavaScript(script));
      }
      if (!result || !(result.expanded || result.submitted)) continue;
      return result.expanded ? { expanded: result.expanded } : { submitted: result.submitted };
    } catch {
      // Frame navigated away or not scriptable.
    }
  }
  return { error: 'No primary action button found on this page.' };
}


/** Returns true if the current page has at least one visible OTP / 2FA field. */
async function pageHasOTPField(tab) {
  try {
    const script = `(() => {
      const inputs = [...document.querySelectorAll('input')];
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      return inputs.some((el) => {
        if (!visible(el) || el.disabled || el.readOnly) return false;
        const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac === 'one-time-code') return true;
        const t = [el.name, el.id, el.placeholder, el.getAttribute('aria-label') || ''].join(' ').toLowerCase();
        return /\\botp\\b|one.?time|verif(y|ication).?code|sms.?code|\\bauth.?code\\b|two.?factor|2fa|confirmation.?code/.test(t);
      });
    })()`;
    return Boolean(await answered(tab.view.webContents.executeJavaScript(script)));
  } catch { return false; }
}

/** Waits until the page is loaded (did-stop-loading) with a safety cap. */
function waitForLoad(tab, ms = 8000) {
  return new Promise((resolve) => {
    const wc = tab.view.webContents;
    const done = () => { wc.off('did-stop-loading', done); resolve(); };
    wc.on('did-stop-loading', done);
    setTimeout(done, ms);
  });
}

/**
 * Multi-step auto login:
 *   1. Navigate to the profile's homepage.
 *   2. For up to 5 steps: wait for page settle → fill → submit. Handles email-then-password-then-
 *      everything-else flows without any site-specific knowledge.
 *   3. On a step that fills 0 fields but shows an OTP field, poll TextChest/OTP source for 30s
 *      and fill the moment a code arrives.
 */
// Hostname → login URL for sites where "the homepage" and "the login page" aren't the same (TM's
// /search has no login form). autoLogin consults this when it needs to pick a destination; the
// profile.url wins when it's set and non-empty.
const KNOWN_LOGIN_URLS = [
  { host: /(^|\.)ticketmaster\.com$/i,  url: 'https://www.ticketmaster.com/member' },
  { host: /(^|\.)ticketmaster\.ca$/i,   url: 'https://www.ticketmaster.ca/member' },
  { host: /(^|\.)ticketmaster\.co\.uk$/i, url: 'https://www.ticketmaster.co.uk/member' },
  { host: /(^|\.)axs\.com$/i,           url: 'https://www.axs.com/customer/account/login' },
  { host: /(^|\.)seatgeek\.com$/i,      url: 'https://seatgeek.com/login' },
  { host: /(^|\.)stubhub\.com$/i,       url: 'https://www.stubhub.com/login' },
];

function loginURLForTab(tab) {
  try {
    const current = tab.view?.webContents?.getURL();
    if (!current) return null;
    const host = new URL(current).hostname;
    for (const entry of KNOWN_LOGIN_URLS) if (entry.host.test(host)) return entry.url;
  } catch {}
  return null;
}

/** Navigate a tab to its sign-in page without filling anything — used by the bulk "Open sign-in"
 * action so a rep can land N accounts on the login screen and manually confirm something before
 * firing Cmd+1 (auto-login) across them. */
function openSignInPage(tab) {
  if (!tabs.includes(tab)) return;
  const profile = findProfile(tab.profileId);
  const target = profile?.url || loginURLForTab(tab);
  if (!target) { notify(`Tab ${tab.slot}: no sign-in URL (set Homepage URL on the profile).`); return; }
  loadInTab(tab, target);
}

async function autoLogin(tab, cardIndex = 0) {
  tab.loggingIn = true; // it waits for the one-time code itself (see maybeAutoOTP)
  try { return await runAutoLogin(tab, cardIndex); } finally { tab.loggingIn = false; }
}

async function runAutoLogin(tab, cardIndex = 0) {
  const profile = findProfile(tab.profileId);
  if (!profile) return { error: 'Assign a profile to this tab first.' };
  // Pick where to go:
  //   1. profile.url (homepage), if set — the user's explicit choice wins.
  //   2. Known login URL for the tab's current host — covers Ticketmaster /search → /member.
  //   3. Fall back to running autofill in-place on whatever is already loaded.
  const target = profile.url || loginURLForTab(tab);
  // Bypass the load scheduler. The scheduler queues background tabs so that a 20-tab session
  // doesn't swamp bandwidth on open, but when the user explicitly fires auto-login on N selected
  // tabs they expect ALL of them to start loading right now, not sit in a queue while autofill
  // runs on the previous page (which was the stale-page / wrong-site problem on bulk Cmd+1).
  if (target) {
    tab.lastURL = target;
    tab.error = null;
    forgetLoads(tab); // drop any queued-but-not-started load for this tab
    try {
      const contents = tab.view?.webContents;
      if (contents && !contents.isDestroyed()) await contents.loadURL(target).catch(() => {});
    } catch {}
  }

  const steps = [];
  for (let step = 0; step < 5; step++) {
    await waitForLoad(tab, step === 0 ? 8000 : 6000);
    await sleep(step === 0 ? between(500, 1400) : between(700, 1600)); // let late-rendered scripts attach their fields, at a reader's pace
    const fill = await autofill(tab, cardIndex);
    if (fill.filled === 0) {
      // Nothing matched. Either we're done, or we're parked on an OTP page waiting for the SMS.
      if (step > 0 && await pageHasOTPField(tab)) {
        const otp = await pollForOTP(tab, cardIndex);
        steps.push(otp);
        if (otp.error) break;
      }
      break;
    }
    await sleep(between(300, 900));
    const submit = await submitForm(tab);
    steps.push({ filled: fill.filled, submitted: submit.submitted, error: submit.error });
    if (submit.error) break;
    await sleep(between(1100, 1900)); // let the next page's URL start loading before we re-check
  }

  const totalFilled = steps.reduce((n, s) => n + (s.filled ?? 0), 0);
  const otpStep = steps.find((s) => s.otpFilled);
  const errorStep = steps.find((s) => s.error);
  if (errorStep) return { filled: totalFilled, error: errorStep.error };
  if (steps.length === 0) return { filled: 0, error: 'Nothing to fill — login form may not be on this page.' };
  return {
    filled: totalFilled,
    submitted: steps.map((s) => s.submitted).filter(Boolean).join(' → '),
    otpFilled: otpStep?.otpFilled ?? 0,
    stepCount: steps.length,
  };
}

/** Poll loop for an OTP page — tries autofill (which pulls the latest code) every 3s for 30s. */
async function pollForOTP(tab, cardIndex) {
  const started = Date.now();
  while (Date.now() - started < 30000) {
    // Bail if the tab is gone — in a bulk auto-login the user often closes some tabs mid-flow;
    // the loop used to keep running executeJavaScript against a destroyed webContents.
    if (!tabs.includes(tab) || tab.view?.webContents?.isDestroyed?.()) {
      return { otpFilled: 0, error: 'Tab closed before OTP arrived.' };
    }
    const otpFill = await autofill(tab, cardIndex);
    if (otpFill.filled > 0) {
      await sleep(300);
      const otpSubmit = await submitForm(tab);
      return { otpFilled: otpFill.filled, submitted: otpSubmit.submitted };
    }
    await sleep(3000);
  }
  return { otpFilled: 0, error: 'Logged in, but no OTP arrived in 30 seconds. Enter it by hand.' };
}

/** Fills the form, waits briefly for the page to react, then clicks the primary action. One click → one page. */
async function autofillAndSubmit(tab, cardIndex = 0) {
  const fillResult = await autofill(tab, cardIndex);
  // If autofill expanded nothing (empty page), submit will try to click "Add new address" instead.
  if (fillResult.filled === 0) {
    const expand = await submitForm(tab);
    if (expand.expanded) return { filled: 0, expanded: expand.expanded, note: `Clicked "${expand.expanded}" — try Autofill & Submit again when the form loads.` };
    return { filled: 0, error: fillResult.error ?? expand.error };
  }
  // Don't press Pay/Continue without a CVV for the card the page is showing.
  if (fillResult.cvvMismatch) return { filled: fillResult.filled, error: fillResult.error };
  // Small pause so sites that validate on blur settle before we click.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const submit = await submitForm(tab);
  if (submit.error) return { filled: fillResult.filled, error: `Filled ${fillResult.filled} field(s), but: ${submit.error}` };
  return { filled: fillResult.filled, submitted: submit.submitted };
}

function setColor(tab, hex) {
  tab.color = TAB_COLORS.some((c) => c.hex === hex) ? hex : null;
  sendState();
}

function setNote(tab, text) {
  tab.note = String(text ?? '').slice(0, 5000);
  sendState();
}

function clearTimer(tab) {
  if (tab.timer) clearTimeout(tab.timer.handle);
  tab.timer = null;
}

function setTimer(tab, minutes) {
  clearTimer(tab);
  tab.timerDone = false;
  const ms = Number(minutes) * 60_000;
  if (ms > 0 && ms <= 24 * 3_600_000) {
    tab.timer = { endsAt: Date.now() + ms, handle: setTimeout(() => fireTimer(tab), ms) };
  }
  sendState();
}

function fireTimer(tab) {
  tab.timer = null;
  if (!tabs.includes(tab)) return;
  tab.timerDone = true;
  if (Notification.isSupported()) {
    const notification = new Notification({
      title: `Tab ${tab.slot}: time to check back`,
      body: tab.view.webContents.getTitle() || tab.lastURL || '',
    });
    notification.on('click', () => {
      if (!win) return;
      win.show();
      if (tabs.includes(tab)) selectTab(tab.id);
    });
    notification.show();
  }
  win?.webContents.send('alert-sound');
  win?.flashFrame(true);
  sendState();
}

/**
 * Types text into whatever field is focused in the page, as if pasted. If nothing in the page is focused
 * (e.g. the user just clicked something in the Tools panel), re-focuses the most likely candidate: the
 * currently active element in the page, falling back to the first visible, editable field.
 */
async function insertText(tab, text) {
  const contents = tab.view.webContents;
  contents.focus();
  const value = String(text ?? '');
  // Ask the page which field should receive this: the one the user picked (document.activeElement when
  // it is editable) wins; otherwise fall back to the first visible editable field.
  await contents.executeJavaScript(`(() => {
    const editable = (el) => el && (
      (el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden'].includes((el.type || 'text').toLowerCase()))
      || el.tagName === 'TEXTAREA'
      || el.isContentEditable
    );
    const active = document.activeElement;
    if (editable(active)) return;
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const target = [...document.querySelectorAll('input, textarea, [contenteditable]')].find((el) => editable(el) && visible(el));
    target?.focus();
  })()`).catch(() => {});
  contents.insertText(value);
}

function selectedTab() {
  return tabs.find((t) => t.id === selectedId) ?? null;
}

function selectTab(id) {
  selectedId = id;
  const tab = selectedTab();
  if (tab && pinnedSeatOrders.length) maybeInjectSeatMatcher(tab, tab.view?.webContents.getURL());
  if (tab) tab.timerDone = false;
  showSelected();
  // Background tabs stay muted; the active tab unmutes. Toggle only shifts audio, never navigates.
  updateTabAudioMuting();
  updateTabThrottling();
  if (tab?.queuedLoad) startQueuedLoad(tab);
  sendState();
}

// Mute every tab except the selected one. The user can override per-tab via the Audio toggle, but
// the default behavior is "only the tab I'm looking at is allowed to make noise."
let globalMute = false;
function updateTabAudioMuting() {
  for (const tab of tabs) {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) continue;
    try { contents.setAudioMuted(globalMute || tab.id !== selectedId); } catch {}
  }
}
// Background tabs rest like Chrome's (timers once a second, no painting): that is what keeps 50 tabs from
// eating the CPU the one in front needs. The tab in front never rests, even with the window minimised,
// nor does a tab running a playbook, whose steps are page timers. Settings → Browsing turns it off.
const throttled = (tab) => settings.throttleBackground !== false && tab.id !== selectedId && !tab.playbookRunId;
function updateTabThrottling() {
  for (const tab of tabs) {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) continue;
    try { contents.setBackgroundThrottling(!throttled(tab)); } catch {}
  }
}

function toggleGlobalMute() {
  globalMute = !globalMute;
  updateTabAudioMuting();
  notify(globalMute ? 'Muted every tab.' : 'Unmuted (only the active tab plays audio).');
  sendState();
}

function cycleTab(offset) {
  if (tabs.length === 0) return;
  const index = tabs.indexOf(selectedTab());
  selectTab(tabs[(index + offset + tabs.length) % tabs.length].id);
}

// ---------- Tab groups ----------

const TAB_GROUP_COLORS = [
  '#e03131','#f76707','#f59f00','#2f9e44','#0ca678','#1098ad','#339af0',
  '#1c7ed6','#4263eb','#7048e8','#ae3ec9','#d6336c','#f06595','#8d5524',
];

function findGroup(id) { return groups.find((g) => g.id === id) ?? null; }

/** Puts the group members contiguous in the tabs array (keeps the group block ordering stable),
 * so grouping doesn't shuffle every tab. Members already contiguous stay put. */
function compactGroupBlock(groupId, insertAfterTabId = null) {
  const members = tabs.filter((t) => t.groupId === groupId);
  if (members.length === 0) return;
  // Remove members, then re-insert them at the chosen anchor.
  const others = tabs.filter((t) => t.groupId !== groupId);
  let anchor = insertAfterTabId
    ? others.findIndex((t) => t.id === insertAfterTabId)
    : others.findIndex((t) => t.pinned && !t.groupId) + others.filter((t) => t.pinned).length;
  if (anchor < 0) anchor = others.length - 1;
  const result = [...others.slice(0, anchor + 1), ...members, ...others.slice(anchor + 1)];
  tabs = result;
}

function createGroup({ tabIds = [], name = 'Group', color = null } = {}) {
  const id = randomUUID();
  const g = { id, name: String(name || 'Group').slice(0, 40), color: color || TAB_GROUP_COLORS[groups.length % TAB_GROUP_COLORS.length], collapsed: false };
  groups.push(g);
  for (const tid of tabIds) {
    const tab = tabs.find((t) => t.id === tid);
    if (tab) tab.groupId = id;
  }
  compactGroupBlock(id, tabIds[0] ?? null);
  sendState();
  return g;
}

function renameTabGroup(id, name) {
  const g = findGroup(id);
  if (!g) return;
  g.name = String(name || '').slice(0, 40);
  sendState();
}
function setGroupColor(id, color) {
  const g = findGroup(id);
  if (!g || !color) return;
  g.color = color;
  sendState();
}
function toggleGroupCollapse(id) {
  const g = findGroup(id);
  if (!g) return;
  g.collapsed = !g.collapsed;
  sendState();
}
function ungroupTab(tabId) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab || !tab.groupId) return;
  const groupId = tab.groupId;
  tab.groupId = null;
  // If the group is now empty, drop it. If not, keep it and compact.
  if (!tabs.some((t) => t.groupId === groupId)) {
    groups = groups.filter((g) => g.id !== groupId);
  }
  sendState();
}
function addTabsToGroup(groupId, tabIds) {
  if (!findGroup(groupId)) return;
  for (const tid of tabIds) {
    const tab = tabs.find((t) => t.id === tid);
    if (tab) tab.groupId = groupId;
  }
  compactGroupBlock(groupId);
  sendState();
}
async function closeGroup(id) {
  const g = findGroup(id);
  if (!g) return;
  const victims = tabs.filter((t) => t.groupId === id);
  if (victims.length > 3 && win) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [`Close ${victims.length} tabs`, 'Cancel'],
      defaultId: 1, cancelId: 1,
      message: `Close ${victims.length} tabs in "${g.name}"?`,
      detail: 'Pinned tabs are kept. This cannot be undone.',
    });
    if (response !== 0) return;
  }
  for (const tab of victims) if (!tab.pinned) closeTab(tab, { force: false });
  groups = groups.filter((grp) => grp.id !== id);
  sendState();
}

function moveTab(id, toIndex) {
  const from = tabs.findIndex((t) => t.id === id);
  if (from === -1) return;
  const clamped = Math.max(0, Math.min(tabs.length - 1, Number(toIndex) | 0));
  if (clamped === from) return;
  const [tab] = tabs.splice(from, 1);
  tabs.splice(Math.min(clamped, tabs.length), 0, tab);
  sendState();
}

/** Closes a list of tabs. Pinned tabs are skipped (users expect pin to protect against bulk close).
 * Prompts a confirmation when more than 3 tabs would close, since Ctrl+A → × is easy to trigger by
 * accident on a 20-tab session and losing that much state would be hostile. Returns the count. */
async function closeTabs(ids) {
  if (!Array.isArray(ids)) return 0;
  const targets = ids.map((id) => tabs.find((t) => t.id === id)).filter((t) => t && !t.pinned);
  if (targets.length === 0) return 0;
  if (targets.length > 3 && win) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [`Close ${targets.length} tabs`, 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `Close ${targets.length} tabs?`,
      detail: 'Pinned tabs are kept. This cannot be undone.',
    });
    if (response !== 0) return 0;
  }
  for (const tab of targets) closeTab(tab);
  return targets.length;
}

function togglePinTab(tab) {
  if (!tabs.includes(tab)) return;
  tab.pinned = !tab.pinned;
  // Pinned tabs move to the start of the strip so they're always visible even in a wide session.
  if (tab.pinned) {
    const from = tabs.indexOf(tab);
    if (from !== -1) {
      tabs.splice(from, 1);
      // Insert after the last existing pinned tab, so pins stack in the order they were pinned.
      let insertAt = 0;
      while (insertAt < tabs.length && tabs[insertAt].pinned) insertAt++;
      tabs.splice(insertAt, 0, tab);
    }
  }
  sendState();
}

/** Only the selected tab's view is attached; background tabs keep running detached. */
function showSelected() {
  if (!win || win.isDestroyed()) return;
  for (const child of win.contentView.children) {
    if (child === selectedTab()?.view) continue;
    child.setVisible(false); // tells the page it is hidden, so a resting tab really rests; layout() shows it again
    win.contentView.removeChildView(child);
  }
  const tab = selectedTab();
  if (mode === 'browser' && tab) {
    win.contentView.addChildView(tab.view);
    layout();
  }
}

function layout() {
  const tab = selectedTab();
  if (!win || !tab) return;
  // Page views are drawn above the window UI, so hide the page while a dialog (Settings…) is open.
  if (tab.view.getVisible() === overlayOpen) tab.view.setVisible(!overlayOpen);
  const [width, height] = win.getContentSize();
  tab.view.setBounds({
    x: insets.left,
    y: insets.top,
    width: Math.max(0, width - insets.right - insets.left),
    height: Math.max(0, height - insets.top - insets.bottom),
  });
}

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]; // Chrome's own

/** Zooms the tab's page one step in (1) or out (-1), or back to 100% (0). As in Chrome, it holds for the site. */
function zoomTab(tab, direction) {
  const contents = tab.view.webContents;
  const now = contents.getZoomFactor();
  const next = direction === 0 ? 1
    : direction > 0 ? ZOOM_STEPS.find((step) => step > now + 0.01) : ZOOM_STEPS.findLast((step) => step < now - 0.01);
  if (next) contents.setZoomFactor(next);
  sendState();
}

// Accounts the site locked, suspended or stopped with an ID check: { [profileId]: { at, reason } };
// `reason` is what the page said, or null when the user marked it.
let lockedAccounts = null;
function lockedMap() {
  if (!lockedAccounts) {
    try { lockedAccounts = JSON.parse(fs.readFileSync(dataPath('locked-accounts.json'), 'utf8')) ?? {}; } catch { lockedAccounts = {}; }
    for (const [id, entry] of Object.entries(lockedAccounts)) if (typeof entry === 'number') lockedAccounts[id] = { at: entry, reason: null };
  }
  return lockedAccounts;
}

/** Marks an account as locked, or as usable again. It stays so after a restart. */
function setAccountLocked(profileId, locked, reason = null) {
  const profile = findProfile(profileId);
  if (!profile) return;
  if (locked) lockedMap()[profileId] = { at: Date.now(), reason };
  else {
    delete lockedMap()[profileId];
    // The page that marked it may still be open: it must not mark the account again at once.
    for (const tab of tabs) if (tab.profileId === profileId) tab.lockClearedOn = tab.view.webContents.getURL();
  }
  writeData('locked-accounts.json', lockedMap());
  sendState();
  notify(locked ? `${profile.profile} is ${reason ? `locked: the site asks for an ${reason}` : 'marked as locked'}. New tabs skip it.` : `${profile.profile} is no longer marked as locked.`);
}

/**
 * Marks the tab's account when its page says the account is locked. Approved by the owner on 2026-12-16:
 * the visible text only, on the ticket sites only, read from an isolated world the page can't see.
 */
async function checkLockedPage(tab) {
  const contents = tab.view.webContents;
  if (contents.isDestroyed()) return;
  const url = contents.getURL();
  const { profileId } = tab;
  if (!profileId || lockedMap()[profileId] || tab.lockClearedOn === url || !isAccountSite(url)) return;
  const text = await inHumanWorld(contents, "document.body ? document.body.innerText.slice(0, 20000) : ''").catch(() => '');
  const reason = lockReason(text);
  // The tab may have moved on, or been given another account, while the page was read.
  if (reason && tabs.includes(tab) && tab.profileId === profileId && tab.view.webContents === contents && contents.getURL() === url) setAccountLocked(profileId, true, reason);
}

// Its own listener, so the engine's page setup stays as it is. The message can be drawn well after the load.
app.on('web-contents-created', (_created, contents) => {
  let timers = [];
  const look = () => {
    timers.forEach(clearTimeout);
    timers = [500, 2500, 7000].map((ms) => setTimeout(() => {
      const tab = tabs.find((t) => t.view?.webContents === contents);
      if (tab) checkLockedPage(tab);
    }, ms));
  };
  for (const event of ['dom-ready', 'did-stop-loading', 'did-navigate-in-page']) contents.on(event, look);
  contents.once('destroyed', () => {
    timers.forEach(clearTimeout);
    // Any page can close itself (a pay or sign-in window does, once it is done). Its tab closes with it:
    // a tab left without a page made every later action on it fail, and froze the tab strip.
    if (!win || win.isDestroyed()) return; // the app is closing
    for (const tab of tabs.filter((t) => t.view && (!t.view.webContents || t.view.webContents.isDestroyed()))) closeTab(tab, { force: true });
  });
});

function nextUnusedProfile() {
  const groupProfiles = profiles.filter((p) => inActiveGroup(p) && !lockedMap()[p.id]);
  const inUse = new Set(tabs.map((t) => t.profileId).filter(Boolean));
  return groupProfiles.find((p) => !inUse.has(p.id)) || null;
}

/**
 * The account for a tab about to open. Tabs always carry one, so undefined means: open nothing (the user
 * is told why). null only while there are no accounts at all, when TabSolo is a plain browser.
 */
function claimAccount() {
  if (profiles.length === 0) return null;
  if (!hasActiveGroup()) {
    notify('Choose the group you are working in first; new tabs open with its accounts.');
    win?.webContents.send('toggle-panel', 'pick-profile');
    return undefined;
  }
  const free = nextUnusedProfile();
  if (!free) notify(`Every account in ${groupName(settings.activeGroup)} already has a tab open${profiles.some((p) => inActiveGroup(p) && lockedMap()[p.id]) ? ' or is locked' : ''}. Click "+ No profile" for a tab without one.`);
  return free?.id;
}

/** For tabs that must open whatever happens (orders, the last tab closed): a free account, else the current tab's, else any. */
const accountForTab = () => nextUnusedProfile()?.id ?? selectedTab()?.profileId ?? profiles.find(inActiveGroup)?.id ?? null;

function openCleanTab({ url = null } = {}) {
  if (mode !== 'browser') return null;
  const profileId = claimAccount();
  if (profileId === undefined) return null;
  const free = findProfile(profileId);
  const tab = createTab({ url: url || free?.url || config.startURL || 'about:blank', profileId, select: true });
  if (free) notify(`Opened clean tab on ${free.profile}.`);
  return tab;
}

function cloneIntoNextProfile(tab) {
  if (!tab || mode !== 'browser') return null;
  const free = nextUnusedProfile();
  if (!free) {
    notify('Every account in this group already has a tab open or is locked.');
    return null;
  }
  const url = intendedURL(tab) || free.url || config.startURL;
  const clone = createTab({ url, profileId: free.id, select: true });
  if (tab.note) setNote(clone, tab.note);
  if (tab.color) clone.color = tab.color;
  const order = tabOrderPayload.get(tab);
  if (order) tabOrderPayload.set(clone, order);
  sendState();
  notify(`Opened current page in ${free.profile}.`);
  return clone;
}

function closeDuplicateTabs() {
  const seen = new Set();
  const dupes = [];
  for (const t of tabs) {
    const url = (t.view?.webContents?.getURL?.() || t.lastURL || '').replace(/#.*$/, '');
    const key = `${t.partition}|${url}`;
    if (url && seen.has(key) && !t.pinned) dupes.push(t);
    else seen.add(key);
  }
  for (const t of dupes) closeTab(t);
  notify(dupes.length > 0 ? `Closed ${dupes.length} duplicate tab${dupes.length === 1 ? '' : 's'}.` : 'No duplicate tabs found.');
  return dupes.length;
}

function copyAllTabUrls(onlyIds = null) {
  const poolTabs = Array.isArray(onlyIds) && onlyIds.length > 0
    ? onlyIds.map((id) => tabs.find((t) => t.id === id)).filter(Boolean)
    : tabs;
  const urls = poolTabs
    .map((t) => t.view?.webContents?.getURL?.() || t.lastURL || '')
    .filter((u) => /^https?:/i.test(u));
  if (urls.length === 0) {
    notify('No web URLs to copy.');
    return 0;
  }
  clipboard.writeText(urls.join('\n'));
  notify(`Copied ${urls.length} tab URL${urls.length === 1 ? '' : 's'}.`);
  return urls.length;
}

function showGroupMenu(groupId) {
  const group = groups.find((g) => g.id === groupId);
  if (!group || !win) return;
  const memberIds = tabs.filter((t) => t.groupId === group.id).map((t) => t.id);
  const memberTabs = tabs.filter((t) => t.groupId === group.id);
  Menu.buildFromTemplate([
    { label: `${group.name} (${memberTabs.length} tab${memberTabs.length === 1 ? '' : 's'})`, enabled: false },
    { label: group.collapsed ? 'Expand Group' : 'Collapse Group', click: () => toggleGroupCollapse(group.id) },
    { label: 'Rename Group…', click: () => win?.webContents.send('prompt-group-rename', { id: group.id, name: group.name }) },
    {
      label: 'Color',
      submenu: TAB_COLORS.map((c) => ({
        label: c.name,
        type: 'radio',
        checked: group.color === c.hex,
        click: () => setGroupColor(group.id, c.hex),
      })),
    },
    { type: 'separator' },
    { label: 'Quick Login All in Group', enabled: memberTabs.some((t) => t.profileId), click: () => memberTabs.filter((t) => t.profileId).forEach((t) => inTurn(t, () => autoLogin(t))) },
    { label: 'Reload Group Tabs', enabled: memberTabs.length > 0, click: () => memberTabs.forEach(reloadTab) },
    { label: 'Burn IP on Group', enabled: perTabProxies() && memberTabs.length > 0, click: async () => { if (await okToSwitchIP(memberTabs)) memberTabs.forEach((t) => burnIP(t)); } },
    { label: 'Copy Group URLs', enabled: memberTabs.length > 0, click: () => copyAllTabUrls(memberIds) },
    { type: 'separator' },
    { label: 'Ungroup Tabs', click: () => { for (const id of memberIds) ungroupTab(id); } },
    { label: 'Close Group & Tabs', click: () => closeGroup(group.id) },
  ]).popup({ window: win });
}

/**
 * Writes the currently-open tabs to a CSV: slot, title, URL, profile, proxy, note, order id.
 * Useful as a shift handover or an audit of what the rep was working on.
 */
async function exportTabsCSV() {
  if (!win) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('documents'), `TabSolo session ${stamp}.csv`),
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return;
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const header = ['Slot', 'Title', 'URL', 'Profile', 'Proxy', 'Order', 'Note'];
  const rows = tabs
    .filter((t) => t.partition !== SHEETS_PARTITION)
    .map((t) => {
      const url = t.view?.webContents?.getURL?.() || t.lastURL || '';
      const title = t.view?.webContents?.getTitle?.() || '';
      const profileName = findProfile(t.profileId)?.profile || '';
      const payload = tabOrderPayload.get(t);
      const orderId = payload?.order_id ?? payload?.orderId ?? '';
      return [t.slot, title, url, profileName, proxyLabel(t.proxy) || 'Direct', orderId, (t.note || '').slice(0, 500)];
    });
  const csv = [header, ...rows].map((r) => r.map(esc).join(',')).join('\n');
  await fs.promises.writeFile(filePath, csv);
  notify(`Exported ${rows.length} tab${rows.length === 1 ? '' : 's'} → ${filePath}`);
}

async function screenshot(tab) {
  const image = await tab.view.webContents.capturePage();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('pictures'), `Tab ${tab.slot} ${stamp}.png`),
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  });
  if (!canceled && filePath) await fs.promises.writeFile(filePath, image.toPNG());
}

/** The toolbar's ⋯ menu. Native, so it opens above the page instead of behind it. */
function showMoreMenu() {
  const tab = selectedTab();
  Menu.buildFromTemplate([
    { label: 'New Clean Tab (Next Unused Account)', accelerator: 'CmdOrCtrl+Shift+N', click: () => openCleanTab() },
    { label: 'New Tab Without a Profile', click: () => runCommand('newPlainTab') },
    { label: 'Open Current Page in Next Unused Account', enabled: Boolean(tab), click: () => cloneIntoNextProfile(tab) },
    { type: 'separator' },
    { label: 'Quick Login This Tab', enabled: Boolean(tab?.profileId), click: () => tab && inTurn(tab, () => autoLogin(tab)) },
    { label: 'Clear This Tab & New IP…', click: () => confirmHardReset() },
    { label: 'Reload Every Tab', click: () => tabs.forEach(reloadTab) },
    { label: 'Close Duplicate Tabs', enabled: tabs.length > 1, click: () => closeDuplicateTabs() },
    { type: 'separator' },
    { label: 'Copy All Tab URLs', enabled: tabs.length > 0, click: () => copyAllTabUrls() },
    { label: 'Save a Screenshot', enabled: Boolean(tab), click: () => runCommand('screenshot') },
    { label: 'Export Open Tabs to CSV…', enabled: tabs.length > 0, click: () => exportTabsCSV() },
    { type: 'separator' },
    { label: 'Clear Every Session & Cookie…', click: () => clearAllBrowsingData() },
    { label: 'Close All Tabs and Start Over', click: () => endSession() },
  ]).popup({ window: win });
}

function showTabMenu(tab, multi) {
  const can = perTabProxies();
  const groupProfiles = profiles.filter(inActiveGroup);
  const profileItems = groupProfiles.slice(0, 40).map((profile) => {
    const open = tabs.filter((t) => t.profileId === profile.id);
    const status = [lockedMap()[profile.id] && 'locked', open.length > 0 && `open in tab ${open.map((t) => t.slot).join(', ')}`].filter(Boolean).join(', ') || 'free';
    return {
      label: `${profile.profile}  (${status})`,
      type: 'radio',
      checked: tab.profileId === profile.id,
      // As in the profile list: an account that is already open is shown, not opened a second time.
      click: () => (open.length > 0 ? selectTab(open.includes(tab) ? tab.id : open[0].id) : setProfile(tab, profile.id)),
    };
  });
  // When the user right-clicks a tab that's part of a larger multi-select, show the bulk variants
  // at the top of the menu so repetitive per-tab clicks turn into a single action.
  const bulkIds = Array.isArray(multi) && multi.includes(tab.id) && multi.length > 1 ? multi.slice() : null;
  const bulkTabs = bulkIds ? bulkIds.map((id) => tabs.find((t) => t.id === id)).filter(Boolean) : null;
  const bulkSection = bulkTabs && bulkTabs.length > 1 ? [
    { label: `${bulkTabs.length} tabs selected`, enabled: false },
    { label: `Group ${bulkTabs.length} tabs…`, click: () => createGroup({ tabIds: bulkIds, name: 'Group' }) },
    { label: `Clear cookies on ${bulkTabs.length}`, click: async () => {
      await clearCookiesOnTabs(bulkIds); // notifies its own result (incl. partial failures)
    } },
    { label: `Burn IP on ${bulkTabs.length}`, enabled: can, click: async () => { if (await okToSwitchIP(bulkTabs)) bulkTabs.forEach((t) => burnIP(t)); } },
    { label: `Clear & New IP on ${bulkTabs.length}`, click: async () => { if (await okToSwitchIP(bulkTabs, true)) bulkTabs.forEach((t) => clearThisTab(t)); } },
    { label: `Watch for URL on ${bulkTabs.length}…`, click: () => promptWatchPattern(tab, bulkIds) },
    { label: `Open sign-in page on ${bulkTabs.length}`, click: () => bulkTabs.forEach((t) => spaced(t, openSignInPage)) },
    { label: `Quick Login on ${bulkTabs.length}`, enabled: bulkTabs.some((t) => t.profileId), click: () => bulkTabs.filter((t) => t.profileId).forEach((t) => inTurn(t, () => autoLogin(t))) },
    { label: `Go Home on ${bulkTabs.length}`, click: () => bulkTabs.forEach((t) => runCommand('home', t.id)) },
    { label: `Copy ${bulkTabs.length} URLs`, click: () => copyAllTabUrls(bulkIds) },
    { label: `Close ${bulkTabs.length} tabs`, click: () => closeTabs(bulkIds) },
    { type: 'separator' },
  ] : [];
  Menu.buildFromTemplate([
    ...bulkSection,
    { label: tab.pinned ? 'Unpin Tab' : 'Pin Tab', click: () => togglePinTab(tab) },
    { label: tab.watchPattern ? `Watching: ${tab.watchPattern.slice(0, 40)} — change…` : 'Watch for URL…', click: () => promptWatchPattern(tab) },
    {
      label: 'Group',
      submenu: [
        { label: 'New group with this tab', click: () => createGroup({ tabIds: [tab.id], name: 'Group' }) },
        ...groups.map((g) => ({
          label: g.name, type: 'radio', checked: tab.groupId === g.id,
          click: () => addTabsToGroup(g.id, [tab.id]),
        })),
        { type: 'separator' },
        { label: 'Remove from group', enabled: Boolean(tab.groupId), click: () => ungroupTab(tab.id) },
      ],
    },
    { label: 'Duplicate Tab', click: () => duplicateTab(tab) },
    { label: 'Open in Next Unused Account', click: () => cloneIntoNextProfile(tab) },
    {
      label: hasActiveGroup() ? `Set Profile (${groupName(settings.activeGroup)})` : 'Set Profile',
      enabled: groupProfiles.length > 0,
      submenu: [
        { label: 'None', type: 'radio', checked: !tab.profileId, click: () => setProfile(tab, null) },
        ...profileItems,
        ...(groupProfiles.length > 40 ? [{ label: 'More in the Tools panel…', enabled: false }] : []),
      ],
    },
    { label: 'Quick Login', enabled: Boolean(tab.profileId), click: () => inTurn(tab, () => autoLogin(tab)) },
    { label: 'Autofill From Profile', enabled: Boolean(tab.profileId), click: () => autofill(tab) },
    { label: 'Account Is Locked or Banned', type: 'checkbox', checked: Boolean(lockedMap()[tab.profileId]), enabled: Boolean(tab.profileId), click: () => setAccountLocked(tab.profileId, !lockedMap()[tab.profileId]) },
    { label: 'Clear Profile Cookies', enabled: Boolean(tab.profileId), click: () => clearProfileCookies(tab) },
    { type: 'separator' },
    { label: 'Burn IP and Reload', enabled: can, click: () => runCommand('burn', tab.id) },
    { label: tab.proxy ? 'Switch to Local IP' : 'Switch to Proxy', enabled: can, click: () => toggleProxy(tab) },
    {
      label: 'Region',
      enabled: can && pool.regions.length > 0,
      submenu: pool.regions.map((region) => ({
        label: region.toUpperCase(), type: 'radio', checked: tab.region === region, click: () => setRegion(tab, region),
      })),
    },
    { type: 'separator' },
    {
      label: 'Color',
      submenu: [
        { label: 'None', type: 'radio', checked: !tab.color, click: () => setColor(tab, null) },
        ...TAB_COLORS.map((c) => ({ label: c.name, type: 'radio', checked: tab.color === c.hex, click: () => setColor(tab, c.hex) })),
      ],
    },
    {
      label: 'Timer',
      submenu: [
        ...TIMER_PRESETS.map((minutes) => ({ label: `${minutes} min`, click: () => setTimer(tab, minutes) })),
        { type: 'separator' },
        { label: 'Clear Timer', enabled: Boolean(tab.timer), click: () => setTimer(tab, 0) },
      ],
    },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(tab, { force: true }) },
  ]).popup({ window: win });
}

// ---------- UI bridge ----------

// Busy pages (single-page apps, queues) fire navigation and title events many times a second in every
// tab. Each state message re-renders the window, so they're coalesced to at most one every
// STATE_INTERVAL_MS and skipped entirely when nothing visible changed.
const STATE_INTERVAL_MS = 100;
let stateTimer = null;
let lastStateAt = 0;
let lastStateJSON = '';

// A site's icon as a data: URL, downloaded by the tab's own session. The tab bar must not load the
// address itself: that request would leave from this computer without the tab's proxy or cookies.
// shortcut: icons over 50 KB are dropped (every tab's icon travels with each state update), raise if real sites need it.
const FAVICON_MAX_BYTES = 50_000;
async function faviconDataURL(tabSession, url) {
  if (typeof url !== 'string') return null;
  if (url.startsWith('data:image/')) return url.length <= FAVICON_MAX_BYTES * 1.4 ? url : null;
  if (!/^https?:\/\//.test(url)) return null;
  try {
    const res = await tabSession.fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok || Number(res.headers.get('content-length')) > FAVICON_MAX_BYTES) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > FAVICON_MAX_BYTES) return null;
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    return `data:${type.startsWith('image/') ? type : 'image/x-icon'};base64,${bytes.toString('base64')}`;
  } catch { return null; }
}

// Icons travel on their own, not inside every state update: 50 tabs' icons are too much to stringify ten times a second.
function sendFavicon(tab) {
  if (win && !win.isDestroyed()) win.webContents.send('favicon', tab.id, tab.favicon ?? null);
}

function sendState() {
  if (stateTimer) return;
  const wait = Math.max(0, lastStateAt + STATE_INTERVAL_MS - Date.now());
  stateTimer = setTimeout(flushState, wait);
}

function flushState() {
  stateTimer = null;
  lastStateAt = Date.now();
  if (!win || win.isDestroyed()) return;
  const next = snapshot();
  const json = JSON.stringify(next);
  if (json !== lastStateJSON) {
    saveSessionState();
    lastStateJSON = json;
    win.webContents.send('state', next);
  }
  updateMenu();
}

function snapshot() {
  const poolStats = pool?.coolStats?.() ?? null;
  return {
    mode,
    groups: groupList(),
    clockZone,
    lockedAccounts: lockedMap(),
    activeGroup: hasActiveGroup() ? settings.activeGroup : null,
    recording: recordingActive,
    recordedCount: recordedActions.length,
    perTabProxies: perTabProxies(),
    poolStats, // { total, cool, entries } for list pools; null otherwise
    tabGroups: groups.map((g) => ({ id: g.id, name: g.name, color: g.color, collapsed: g.collapsed })),

    regions: pool?.regions ?? [],
    selectedId,
    tabs: tabs.map((tab) => {
      const contents = tab.view.webContents;
      const url = contents.getURL();
      const profile = findProfile(tab.profileId);
      const onSheet = isSheetsURL(url);
      let host = '';
      try {
        host = new URL(url || tab.lastURL).host;
      } catch {}
      return {
        id: tab.id,
        slot: tab.slot,
        title: contents.getTitle() || (tab.queuedLoad ? 'Waiting to load…' : host || 'New Tab'),
        url: url || tab.lastURL || '',
        // Ads and trackers keep frames loading long after the page is usable; spin for the page only.
        loading: contents.isLoadingMainFrame(),
        queued: Boolean(tab.queuedLoad),
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
        proxy: proxyLabel(tab.proxy),
        proxyParts: tab.proxy
          ? { host: tab.proxy.host, port: tab.proxy.port, username: tab.proxy.username ?? '', hasPassword: Boolean(tab.proxy.password) }
          : null,
        // For account tabs: 'account' | 'backup' | 'pinned' | 'direct', plus "backup n of m".
        proxyKind: profileSessionFor(tab.partition)?.proxyInfo?.kind ?? null,
        timezone: tab.timezone ?? null,
        pageZone: tab.pageZone ?? null,
        region: tab.region,
        error: tab.error,
        color: tab.color,
        note: tab.note,
        timerEndsAt: tab.timer?.endsAt ?? null,
        timerDone: tab.timerDone,
        profileId: profile?.id ?? null,
        profileName: profile?.profile ?? null,
        muted: contents.isAudioMuted?.() ?? false,
        zoom: contents.getZoomFactor(),
        pinned: Boolean(tab.pinned),
        attention: Boolean(tab.attention),
        watchPattern: tab.watchPattern || null,
        groupId: tab.groupId || null,
        // When the tab is tracking an invoiced order (opened via Search or the auto-watcher), the
        // order's human-readable number is surfaced so the strip can show a ◆#123 chip and the
        // user never loses the mapping between tab and order.
        orderId: tabOrderPayload.get(tab)?.order_id ?? tabOrderPayload.get(tab)?.orderId ?? null,
        order: orderOnTab(tab),
        onSheet,
      };
    }),
  };
}

const commands = {
  moreMenu: () => showMoreMenu(),
  groupMenu: (_tab, groupId) => showGroupMenu(groupId),
  hardReset: () => confirmHardReset(),
  clearAll: () => clearAllBrowsingData(),
  openCleanTab: (_tab, options) => openCleanTab(options ?? {}),
  cloneIntoNextProfile: (tab) => cloneIntoNextProfile(tab),
  closeDuplicateTabs: () => closeDuplicateTabs(),
  copyAllTabUrls: (_tab, ids) => copyAllTabUrls(Array.isArray(ids) ? ids : null),
  openURLs: (_tab, urls) => {
    if (!Array.isArray(urls) || mode !== 'browser') return 0;
    const clean = urls.map((u) => toURL(u)).filter(Boolean).slice(0, 30);
    if (clean.length === 0) return 0;
    let opened = 0;
    for (const url of clean) {
      const profileId = claimAccount();
      if (profileId === undefined) break;
      createTab({ url, profileId, select: opened === 0 });
      opened++;
    }
    if (opened === clean.length) notify(`Opened ${opened} URL${opened === 1 ? '' : 's'} across tabs.`);
    else if (opened > 0) notify(`Opened ${opened} of ${clean.length} URLs: every account now has a tab open.`);
    return opened;
  },
  // Opens the event's Ticketmaster search in a new tab.
  searchEvent: async (_tab, event) => {
    const url = await eventPageURL(event ?? {});
    if (!url || mode !== 'browser') return;
    // The window asks for the profile first; the tab opens straight in that profile's session.
    const tab = createTab({ url, profileId: event?.profileId ?? accountForTab() });
    setNote(tab, sync.eventSearchNote(event));
    // Keep the order details on the tab so the seat-matcher script can read them once the user has
    // picked the correct event from the search results and reached the event page itself.
    if (event) tabOrderPayload.set(tab, event);
    // Promote the order from "new" to "working" so the Orders panel can filter it out of the queue.
    if (event?.id || event?.orderId) ensureOrderStatusStore().touch(event.id ?? event.orderId);
  },
  // `profileId` asks for one account (favourites, the command box); otherwise the next one not open yet.
  newTab: (_tab, options) => {
    const profileId = options?.profileId ?? claimAccount();
    if (profileId === undefined) return null;
    const open = options?.profileId && tabs.find((t) => t.profileId === profileId);
    if (open) {
      selectTab(open.id);
      return open.id;
    }
    const createOpts = { profileId };
    if (typeof options?.select === 'boolean') createOpts.select = options.select;
    return createTab(createOpts).id;
  },
  // A tab with no account, as on a list without accounts: its own fresh session on the pool's next proxy.
  newPlainTab: () => {
    const tab = createTab({ profileId: null });
    if (profiles.length) notify(`Opened a tab without a profile${tab.proxy ? ', on the next proxy from your list' : ''}.`);
    return tab.id;
  },
  lockAccount: (_tab, options) => setAccountLocked(options?.profileId, Boolean(options?.locked)),
  assignProfiles: (_tab, options) => assignProfiles(options),
  refreshAll: () => tabs.forEach(reloadTab),
  burnAll: async () => { if (await okToSwitchIP(tabs)) return burnAll(); },
  nextTab: () => cycleTab(1),
  previousTab: () => cycleTab(-1),
  endSession: () => endSession(),
  copy: (_tab, text) => clipboard.writeText(String(text ?? '')),
  selectTab: (tab) => selectTab(tab.id),
  closeTab: (tab) => closeTab(tab),
  moveTab: (tab, toIndex) => moveTab(tab.id, toIndex),
  closeTabs: (_tab, ids) => closeTabs(Array.isArray(ids) ? ids : []),
  pinTab: (tab) => togglePinTab(tab),
  // Tab groups — most take a group id (not a tab) in `arg`.
  createGroup: (_tab, arg) => createGroup(arg ?? {}),
  renameGroup: (_tab, arg) => renameTabGroup(arg?.id, arg?.name),
  setGroupColor: (_tab, arg) => setGroupColor(arg?.id, arg?.color),
  toggleGroupCollapse: (_tab, id) => toggleGroupCollapse(id),
  ungroupTab: (tab) => ungroupTab(tab.id),
  addTabsToGroup: (_tab, arg) => addTabsToGroup(arg?.groupId, arg?.tabIds ?? []),
  closeGroup: (_tab, id) => closeGroup(id),
  setWatchPattern: (tab, pattern) => {
    tab.watchPattern = typeof pattern === 'string' && pattern.trim() ? pattern.trim() : null;
    tab.attention = false;
    sendState();
  },
  clearAttention: (tab) => { tab.attention = false; sendState(); },
  duplicate: (tab) => duplicateTab(tab),
  setProfile: (tab, arg) => (arg && typeof arg === 'object'
    ? setProfile(tab, arg.profileId ?? null, { url: typeof arg.url === 'string' ? arg.url : null })
    : setProfile(tab, arg)),
  clearProfileCookies: (tab) => clearProfileCookies(tab),
  clearAllBrowsingData: () => clearAllBrowsingData(),
  clearCookiesOn: async (_tab, ids) => {
    await clearCookiesOnTabs(Array.isArray(ids) ? ids : []); // notifies its own result
  },
  openSignIn: (tab) => openSignInPage(tab),
  autofill: (tab, cardIndex) => inTurn(tab, () => autofill(tab, cardIndex)),
  autofillSubmit: (tab, cardIndex) => inTurn(tab, () => autofillAndSubmit(tab, cardIndex)),
  autoLogin: (tab, cardIndex) => inTurn(tab, () => autoLogin(tab, cardIndex)),
  submitForm: (tab) => submitForm(tab),
  fetchOTP: (tab) => fetchOTPForTab(tab),
  watchOTP: (tab) => watchAndInsertOTP(tab),
  copySecret: (tab, field) => copySecret(tab, field),
  diagnoseSync: (tab) => diagnoseSync(tab),
  burn: async (tab) => { if (await okToSwitchIP([tab])) return burnIP(tab); },
  toggleProxy: (tab) => toggleProxy(tab),
  setRegion: (tab, region) => setRegion(tab, region),
  setColor: (tab, hex) => setColor(tab, hex),
  setNote: (tab, text) => setNote(tab, text),
  setTimer: (tab, minutes) => setTimer(tab, minutes),
  insertText: (tab, text) => insertText(tab, text),
  tabMenu: (tab, multi) => showTabMenu(tab, Array.isArray(multi) ? multi : null),
  reload: (tab) => reloadTab(tab),
  zoomIn: (tab) => zoomTab(tab, 1),
  zoomOut: (tab) => zoomTab(tab, -1),
  zoomReset: (tab) => zoomTab(tab, 0),
  // Home: the tab's profile homepage when it has one, otherwise the launch screen's start page.
  home: (tab) => spaced(tab, () => loadInTab(tab, findProfile(tab.profileId)?.url || config.startURL)),
  stop: (tab) => tab.view.webContents.stop(),
  back: (tab) => tab.view.webContents.navigationHistory.goBack(),
  forward: (tab) => tab.view.webContents.navigationHistory.goForward(),
  navigate: (tab, input) => loadInTab(tab, input),
  // An order's event, from its note, in this tab. Where two orders are for the same event, the one opened here is the one marked.
  // The event is looked up first, as the auto-opener does, so a search lands on the event's own page.
  openOrderEvent: async (tab, { url, orderId, event } = {}) => { tab.workingOrder = String(orderId ?? ''); loadInTab(tab, (event && await eventPageURL(event)) || url); },
  screenshot: (tab) => screenshot(tab).catch((error) => dialog.showErrorBox('Screenshot failed', error.message)),
};

const TABLESS = new Set([
  'hardReset', 'clearAll', 'clearAllBrowsingData', 'searchEvent', 'moreMenu', 'groupMenu',
  'newTab', 'newPlainTab', 'openCleanTab', 'closeDuplicateTabs', 'copyAllTabUrls', 'openURLs',
  'assignProfiles', 'refreshAll', 'burnAll', 'nextTab', 'previousTab', 'endSession', 'closeTabs', 'clearCookiesOn',
]);

/** Runs a command against `tabId`, or the selected tab when omitted. */
function runCommand(name, tabId, arg) {
  const command = commands[name];
  if (!command) return;
  // Usable from the start screen as well as a browsing session.
  if (name === 'clearAllBrowsingData' || name === 'clearAll') return command();
  if (mode !== 'browser') return;
  if (TABLESS.has(name)) return command(null, arg);
  // A tabId that's given but no longer exists must NOT fall back to the selected tab — a stale id on
  // a destructive command (closeTab, clearProfileCookies, burn…) would hit an unrelated account.
  // Only an omitted id means "the selected tab".
  const tab = tabId == null ? selectedTab() : tabs.find((t) => t.id === tabId);
  if (tab) return command(tab, arg);
}

ipcMain.handle('get-initial', () => ({
  config, state: snapshot(), palette: TAB_COLORS, timerPresets: TIMER_PRESETS,
  favicons: Object.fromEntries(tabs.filter((t) => t.favicon).map((t) => [t.id, t.favicon])),
}));
ipcMain.handle('validate', (_event, raw) => validateConfig(normalizeConfig(raw)));
ipcMain.handle('launch', async (_event, raw) => {
  const { group: _group, ...settingsForm } = raw ?? {};
  const next = normalizeConfig(settingsForm);
  const error = validateConfig(next);
  if (error) return error;
  // With several groups the user picks one for this session; it can't change until TabSolo restarts.
  const groups = groupList();
  if (groups.length > 1) {
    const key = typeof raw?.group === 'string' ? raw.group : null;
    if (!groups.some((g) => g.key === key)) return 'Choose the group of accounts to work in.';
    setActiveGroup(key);
  }
  try {
    await startSession(next);
    return null;
  } catch (startError) {
    return startError.message || 'Could not load the proxy list.';
  }
});
/**
 * Scan every proxy in the saved pool against ipquery.io, remove the flagged ones (datacenter, VPN,
 * TOR, known-proxy, risk ≥ 70, or unreachable) from the current running pool AND from the saved
 * config so the start screen doesn't offer them again. Returns the full result set so the UI can
 * show per-proxy reasons.
 *
 * Only works on a 'list' pool: rotating gateways don't have individual exit IPs to score. During
 * the scan every pinned-proxy that gets removed is cleared on each profile so the next launch
 * repins to a surviving one.
 */
async function scanProxyPool() {
  if (!pool?.enabled) return { error: 'Start a browsing session with a proxy list first.' };
  if (pool.kind !== 'list' || pool.list.length === 0) {
    return { error: 'Reputation checks only work on list-based proxy pools, not rotating gateways.' };
  }
  const original = pool.list.slice();
  notify(`Checking ${original.length} proxies against ipquery.io…`);
  const results = await checkProxyReputations(original, ({ done, total }) => {
    if (done === total || done % 5 === 0) win?.webContents.send('notice', `Checked ${done}/${total} proxies…`);
  });
  const flaggedKeys = new Set(results.filter((r) => r.flagged).map((r) => proxyKey(r.proxy)));
  if (flaggedKeys.size === 0) {
    notify(`All ${original.length} proxies passed the reputation check.`);
    return { total: original.length, removed: 0, results };
  }

  // Rebuild config.proxyList text with flagged lines removed. parseProxyList ignores blank/invalid
  // lines, so rebuild by filtering the parsed proxies and reserializing — the user's comments on
  // the saved text are lost, but the surviving endpoints are preserved exactly.
  const survivingProxies = parseProxyList(config.proxyList).filter((p) => !flaggedKeys.has(proxyKey(p)));
  config.proxyList = survivingProxies.map(serializeProxyLine).join('\n');
  writeData('config.json', config);

  // Rebuild the running pool from the cleaned list so New IP / assignment stops handing out dead proxies.
  pool = createPool({ ...config, proxyList: config.proxyList });

  // Any profile pinned to a flagged proxy should be un-pinned so it picks a clean one next time.
  let unpinnedCount = 0;
  for (const profile of profiles) {
    if (profile.pinnedProxy && flaggedKeys.has(proxyKey(profile.pinnedProxy.proxy))) {
      profile.pinnedProxy = null;
      unpinnedCount++;
    }
  }
  if (unpinnedCount > 0) saveProfiles();

  // Open tabs currently on a flagged IP keep browsing on it until burned — warn rather than auto-burn,
  // which would interrupt a checkout mid-flow.
  const stillOnFlagged = tabs.filter((t) => t.proxy && flaggedKeys.has(proxyKey(t.proxy))).length;
  const warn = stillOnFlagged > 0
    ? ` ${stillOnFlagged} open tab${stillOnFlagged === 1 ? ' is' : 's are'} still on a removed IP — use Clear & New IP on them.`
    : '';
  notify(`Removed ${flaggedKeys.size} flagged proxies. ${original.length - flaggedKeys.size} remain.${warn}`);
  return { total: original.length, removed: flaggedKeys.size, unpinned: unpinnedCount, stillOnFlagged, results };
}

/**
 * Scan the proxy list text the user typed on the start screen (before launching a session). Returns
 * the cleaned text so the renderer can swap it into the textarea, plus the per-proxy results so the
 * UI can show flags. Pure function — doesn't touch config.json, profiles, or the running pool.
 */
async function scanProxyPoolText(text) {
  const proxies = parseProxyList(String(text ?? ''));
  if (proxies.length === 0) return { error: 'Paste at least one proxy before checking.' };
  const results = await checkProxyReputations(proxies, ({ done, total }) => {
    if (done === total || done % 5 === 0) win?.webContents.send('notice', `Checked ${done}/${total} proxies…`);
  });
  const flaggedKeys = new Set(results.filter((r) => r.flagged).map((r) => proxyKey(r.proxy)));
  const survivors = proxies.filter((p) => !flaggedKeys.has(proxyKey(p)));
  return {
    total: proxies.length,
    removed: flaggedKeys.size,
    cleanedText: survivors.map(serializeProxyLine).join('\n'),
    results,
  };
}

/**
 * Developer helper: build a fake order record from UI input. Shared between the two test paths
 * (inject into current tab vs. open the full search flow in a new tab).
 */
function fakeOrderFromTestPayload(payload) {
  return {
    event_name: payload?.eventName ?? '',
    occurs_at: payload?.occursAt ?? '',
    section: payload?.section ?? '',
    row: payload?.row ?? '',
    low_seat: payload?.lowSeat ?? null,
    high_seat: payload?.highSeat ?? payload?.lowSeat ?? null,
    quantity: payload?.quantity ?? null,
    order_id: `TEST-${Date.now()}`,
    autoClick: Boolean(payload?.autoClick),
    anyEvent: true, // a test order has no event of its own: it is tried on whatever page is in front
  };
}

async function testSeatMatchOnSelectedTab(payload) {
  const tab = selectedTab();
  if (!tab) return { error: 'Open a tab first.' };
  const contents = tab.view?.webContents;
  if (!contents || contents.isDestroyed()) return { error: 'The tab is not ready.' };
  const url = contents.getURL();
  if (!/ticketmaster\./i.test(url)) {
    return { error: 'Open a ticketmaster.com page in this tab first, then try again.' };
  }
  const fakeOrder = fakeOrderFromTestPayload(payload);
  tabOrderPayload.set(tab, fakeOrder);
  try {
    await inSeatWorld(contents, buildSeatMatchScript(fakeOrder));
    return { ok: true };
  } catch (error) {
    return { error: error?.message || 'Script injection failed.' };
  }
}

async function openSeatMatchTestFlow(payload) {
  if (!payload?.eventName) return { error: 'Enter an event name.' };
  const fakeOrder = fakeOrderFromTestPayload(payload);
  const event = orderToEvent(fakeOrder);
  const url = await eventPageURL(event);
  if (!url) return { error: 'Could not build a Ticketmaster search URL (event name required).' };
  const tab = createTab({ url, select: true });
  setNote(tab, sync.eventSearchNote(event));
  tabOrderPayload.set(tab, fakeOrder);
  return { ok: true, tabId: tab.id };
}

// Dev-only: the menu entries that trigger these are gated on `!app.isPackaged`, so the IPC
// handlers must be too — otherwise a compromised renderer could invoke them in shipped builds.
if (!app.isPackaged) {
  ipcMain.handle('seats:test', (_event, payload) => testSeatMatchOnSelectedTab(payload ?? {}));
  ipcMain.handle('seats:test-flow', (_event, payload) => openSeatMatchTestFlow(payload ?? {}));
}
ipcMain.handle('recorder:start', () => { startRecording(); return { ok: true }; });
ipcMain.handle('recorder:stop', (_event, options) => stopRecording(options ?? {}));
ipcMain.handle('recorder:status', () => ({ active: recordingActive, count: recordedActions.length }));

// Playbook CRUD + run
// Re-save the most recent raw recording as a named playbook. The record-stop path writes a
// recording-<timestamp>.json file first (unconditionally so nothing is ever lost); this handler
// picks the newest such file, re-tags variables against the live order, and saves as a playbook.
ipcMain.handle('playbooks:save-from-last-recording', (_event, { name, orderContext, actions: edited } = {}) => {
  if (!name) return { error: 'Give the playbook a name.' };
  try {
    const dir = app.getPath('userData');
    // Prefer the renderer-edited actions when it supplies them (review flow). Fall back to the
    // backup file so callers that only have the name (e.g. after a restart) still work.
    let actions;
    if (Array.isArray(edited)) {
      actions = edited;
    } else {
      const files = fs.readdirSync(dir)
        .filter((f) => /^recording-\d+\.json$/.test(f))
        .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length === 0) return { error: 'No recent recording found.' };
      const raw = JSON.parse(fs.readFileSync(path.join(dir, files[0].f), 'utf8'));
      actions = playbooksStore.autoBindVariables(raw.actions || [], { order: orderContext || null });
    }
    const hostPatterns = Array.from(new Set((actions || []).map((a) => {
      try { return new URL(a.url || '').hostname; } catch { return null; }
    }).filter(Boolean))).slice(0, 5);
    const pb = playbooksStore.savePlaybook(dir, { name, hostPatterns, actions });
    return { ok: true, playbook: pb };
  } catch (error) {
    return { error: error?.message || 'Could not save playbook.' };
  }
});

ipcMain.handle('playbooks:list', () => playbooksStore.listPlaybooks(app.getPath('userData')));
ipcMain.handle('playbooks:rename', (_event, { id, name } = {}) => {
  if (!id || !name) return { error: 'Give both an id and a name.' };
  try {
    const dir = app.getPath('userData');
    const existing = playbooksStore.readPlaybook(dir, id);
    if (!existing) return { error: 'Playbook not found.' };
    playbooksStore.deletePlaybook(dir, id);
    const saved = playbooksStore.savePlaybook(dir, { ...existing, name });
    return { ok: true, playbook: saved };
  } catch (error) { return { error: error?.message || 'Could not rename.' }; }
});
ipcMain.handle('playbooks:read', (_event, id) => playbooksStore.readPlaybook(app.getPath('userData'), id));
ipcMain.handle('playbooks:delete', (_event, id) => playbooksStore.deletePlaybook(app.getPath('userData'), id));
ipcMain.handle('playbooks:run', (_event, { tabId, playbookId, order } = {}) => runPlaybookOnTab(tabId, playbookId, order));
ipcMain.handle('playbooks:run-on-url', (_event, { url, playbookId, order, profileId } = {}) => runPlaybookOnURL(url, playbookId, order, { profileId }));
ipcMain.handle('playbooks:stop', (_event, runId) => { stopPlaybook(runId); return { ok: true }; });
ipcMain.handle('proxies:scan', () => scanProxyPool());
ipcMain.handle('proxies:scan-text', (_event, text) => scanProxyPoolText(text));
ipcMain.handle('snippets:get', () => loadSnippets());
ipcMain.handle('snippets:save', (_event, list) => saveSnippets(Array.isArray(list) ? list : []));
ipcMain.on('command', (_event, name, tabId, arg) => runCommand(name, tabId, arg));
ipcMain.handle('invoke', (_event, name, tabId, arg) => runCommand(name, tabId, arg));
ipcMain.handle('profiles:list', () => profiles.map((profile) => publicProfile(withSharedOTPKey(profile))));
ipcMain.handle('textchest:get', () => ({ hasKey: Boolean(sharedTextChestKey) }));
ipcMain.handle('textchest:save', (_event, input) => saveTextChestKey(input));
ipcMain.handle('profiles:import-file', () => importProfilesFile());
ipcMain.handle('profiles:export-file', async () => {
  if (profiles.length === 0) return { error: 'No profiles to export yet.' };
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: 'Export profiles',
    defaultPath: `tabsolo-profiles-${new Date().toISOString().slice(0, 10)}.csv`,
    filters: [{ name: 'CSV', extensions: ['csv'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  await fs.promises.writeFile(filePath, profilesToCSV(profiles), 'utf8');
  return { exported: profiles.length, path: filePath };
});
ipcMain.handle('profiles:import-text', (_event, text) => importProfilesText(String(text ?? '')));
ipcMain.handle('profiles:delete', (_event, ids) => deleteProfiles(Array.isArray(ids) ? ids : null));
ipcMain.handle('profiles:save', (_event, input) => saveProfileFromEditor(input));
ipcMain.handle('profiles:open-sheet', (_event, url) => openSheetTab(url));
ipcMain.handle('profiles:import-sheet', (_event, url) => importFromSheetURL(url));
ipcMain.handle('groups:switch', (_event, input) => switchGroup(input));
ipcMain.handle('groups:restart', () => restartForGroup());
ipcMain.handle('groups:rename', (_event, input) => renameGroup(input));
ipcMain.handle('sync:get-settings', () => syncSettingsInfo());
ipcMain.handle('sync:save-settings', (_event, input) => saveSyncCredentials(input));
ipcMain.handle('sync:test', async () => {
  const result = await listSyncOrders({ limit: 1 });
  return result.error ? { error: result.error } : { ok: true, count: result.count };
});
ipcMain.handle('portal:get-settings', () => portalInfo());
ipcMain.handle('portal:save-settings', async (_event, input) => {
  const saved = await savePortalSettings(input);
  return saved.error || saved.warning || !portalWarning() ? saved : { ...saved, warning: `Saved. ${portalWarning()}` };
});
ipcMain.handle('portal:test', async () => {
  const result = await portal.fetchPortalOrders(netFetch, portalSettings, [1]);
  return result.error ? { error: result.error } : { ok: true, warning: portalWarning() };
});
ipcMain.handle('discovery:get-settings', () => discoveryInfo());
ipcMain.handle('discovery:save-settings', (_event, input) => saveDiscoveryKey(input));
ipcMain.handle('discovery:test', () => discovery.checkKey(netFetch, activeDiscoveryKey()));
ipcMain.handle('orders:list', (_event, params) => listSyncOrders(params ?? {}));
ipcMain.handle('orders:detail', (_event, id) => orderDetail(id));
ipcMain.handle('orders:confirm', (_event, id) => sync.confirmOrder(netFetch, activeSyncCredentials(), id, syncBaseURL()));
ipcMain.handle('orders:set-status', (_event, { id, status } = {}) => markOrderStatus(id, status));

// Account health — on-demand background check that returns {profileId, status, reason} per account.
// Runs each profile's probe through its own session so cookies and proxy routing match the real tab
// the user would open. Results are cached so the renderer can render dots without re-querying.
let accountHealthCache = { at: 0, results: [] };
async function runAccountHealthCheck() {
  const sessionFor = (profile) => {
    const entry = profileSessions.get(profile.id);
    const partition = entry?.partition ?? profilePartition(profile.id);
    try { return session.fromPartition(partition); } catch { return null; }
  };
  const proxyFor = (profile) => profileSessions.get(profile.id)?.proxy ?? profile.pinnedProxy?.proxy ?? null;
  const groupProfiles = profiles.filter(inActiveGroup);
  const results = await checkAllAccounts(groupProfiles, sessionFor, { proxyFor });
  accountHealthCache = { at: Date.now(), results };
  win?.webContents.send('account-health-changed', accountHealthCache);
  return accountHealthCache;
}
ipcMain.handle('accounts:health-check', () => runAccountHealthCheck());
ipcMain.handle('accounts:health', () => accountHealthCache);

// ---------- Shortcut customization ----------
//
// Users can rebind any action in shortcuts.js. Overrides are stored as a plain {id: accelerator}
// map in data/shortcuts.json. The merged map is read when building the application menu and sent
// to the renderer so in-window handlers can match keystrokes against the current bindings.

let shortcutOverrides = loadShortcutOverrides();
function loadShortcutOverrides() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dataPath('shortcuts.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {}
  return {};
}
function currentAccelerators() { return resolveAccelerators(shortcutOverrides); }
function saveShortcutOverrides(next) {
  shortcutOverrides = { ...next };
  writeData('shortcuts.json', shortcutOverrides);
  // Rebuild the menu so the new accelerators take effect without a restart.
  updateMenu();
  win?.webContents.send('shortcuts-changed', { accelerators: currentAccelerators() });
}

ipcMain.handle('shortcuts:get', () => ({ actions: ACTIONS, defaults: DEFAULT_BY_ID, overrides: shortcutOverrides, current: currentAccelerators() }));
ipcMain.handle('shortcuts:set', (_event, { id, accelerator }) => {
  if (!(id in DEFAULT_BY_ID)) return { error: 'Unknown action.' };
  const next = { ...shortcutOverrides };
  if (!accelerator || accelerator === DEFAULT_BY_ID[id]) delete next[id];
  else next[id] = String(accelerator);
  saveShortcutOverrides(next);
  return { ok: true, current: currentAccelerators() };
});
ipcMain.handle('shortcuts:reset', () => { saveShortcutOverrides({}); return { ok: true, current: currentAccelerators() }; });
// An order note is as tall as what it shows, up to most of the window. A height of 0 puts it away.
ipcMain.on('order-note', (_event, name, height) => {
  const note = orderNotes.get(name);
  if (!win || !note || note.isDestroyed()) return;
  if (!(height > 0)) return note.hide();
  note.setContentSize(note.getContentSize()[0], Math.round(Math.min(height, win.getContentSize()[1] * 0.8)));
  if (!note.isVisible()) note.showInactive(); // without taking the keyboard from the page
});
ipcMain.on('overlay', (_event, open) => {
  overlayOpen = Boolean(open);
  layout();
});
ipcMain.on('layout-insets', (_event, next) => {
  insets = {
    top: Math.max(0, Math.round(Number(next?.top) || 0)),
    right: Math.max(0, Math.round(Number(next?.right) || 0)),
    bottom: Math.max(0, Math.round(Number(next?.bottom) || 0)),
    left: Math.max(0, Math.round(Number(next?.left) || 0)),
  };
  layout();
});


// Proxy credentials can't go in Chromium's proxy rules, so they're answered here.
app.on('login', (event, webContents, details, authInfo, callback) => {
  if (!authInfo.isProxy) return;
  const tab = webContents ? tabs.find((t) => t.view.webContents === webContents) : null;
  const proxy = tab ? tab.proxy : sharedProxy;
  if (!proxy?.username) return;
  if (tab && countAuthChallenge(tab, details.url) > MAX_PROXY_AUTH_ATTEMPTS) {
    // The proxy keeps rejecting the credentials. Cool it down so the next pick skips it and we don't
    // loop on the same dead IP across tabs.
    if (pool?.markBad && tab.proxy) pool.markBad(tab.proxy, 'auth rejected');
    return;
  }
  event.preventDefault();
  callback(proxy.username, proxy.password ?? '');
});

// ---------- Window & menu ----------

function openSettings() {
  if (!win) return;
  win.webContents.focus();
  win.webContents.send('open-settings');
}

function checkForUpdatesFromMenu() {
  openSettings();
  checkForUpdates({ manual: true });
}

let menuKey = '';

/** Rebuilds the application menu only when something it shows changed (rebuilding it is slow on Windows). */
function updateMenu() {
  const inBrowser = mode === 'browser';
  const can = perTabProxies();
  // Include the user's accelerator overrides in the cache key so rebinding immediately rebuilds.
  const A = currentAccelerators();
  const key = `${inBrowser}|${can}|${Boolean(selectedTab()?.proxy)}|${JSON.stringify(shortcutOverrides)}`;
  if (key === menuKey) return;
  menuKey = key;
  const send = (name) => () => runCommand(name);
  const template = [
    ...(process.platform === 'darwin' ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: openSettings },
        { label: 'Check for Updates…', click: checkForUpdatesFromMenu },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: A.newTab, enabled: inBrowser, click: send('newTab') },
        { label: 'New Clean Tab (Unused Account)', accelerator: A.openCleanTab, enabled: inBrowser, click: send('openCleanTab') },
        { label: 'New Tab Without a Profile', accelerator: A.newPlainTab, enabled: inBrowser, click: send('newPlainTab') },
        { label: 'Duplicate Tab', accelerator: A.duplicate, enabled: inBrowser, click: send('duplicate') },
        { label: 'Close Tab', accelerator: A.closeTab, enabled: inBrowser, click: send('closeTab') },
        { type: 'separator' },
        { label: 'Screenshot', accelerator: 'CmdOrCtrl+Shift+S', enabled: inBrowser, click: send('screenshot') },
        { type: 'separator' },
        { label: 'End Session', accelerator: 'CmdOrCtrl+Shift+E', enabled: inBrowser, click: send('endSession') },
        ...(process.platform === 'darwin' ? [] : [
          { type: 'separator' },
          { label: 'Settings…', accelerator: 'Ctrl+,', click: openSettings },
          { label: 'Check for Updates…', click: checkForUpdatesFromMenu },
        ]),
        process.platform === 'darwin' ? { role: 'close', accelerator: 'CmdOrCtrl+Shift+W' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: A.reload, enabled: inBrowser, click: send('reload') },
        { label: 'Home', accelerator: process.platform === 'darwin' ? 'Cmd+Shift+H' : 'Alt+Home', enabled: inBrowser, click: send('home') },
        { label: 'Refresh All Tabs', accelerator: 'CmdOrCtrl+Shift+R', enabled: inBrowser, click: send('refreshAll') },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: A.zoomIn, enabled: inBrowser, click: send('zoomIn') },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', enabled: inBrowser, visible: false, click: send('zoomIn') }, // the + key without Shift
        { label: 'Zoom Out', accelerator: A.zoomOut, enabled: inBrowser, click: send('zoomOut') },
        { label: 'Actual Size', accelerator: A.zoomReset, enabled: inBrowser, click: send('zoomReset') },
        { type: 'separator' },
        {
          label: 'Open Location',
          accelerator: A.focusAddress,
          enabled: inBrowser,
          click: () => {
            win.webContents.focus();
            win.webContents.send('focus-address');
          },
        },
        {
          label: 'Jump to Tab…',
          accelerator: A.palette,
          enabled: inBrowser,
          click: () => { win?.webContents.focus(); win?.webContents.send('open-palette'); },
        },
        {
          label: 'Tools Panel',
          accelerator: A.toolsPanel,
          enabled: inBrowser,
          click: () => win.webContents.send('toggle-panel'),
        },
        { label: 'Back', accelerator: process.platform === 'darwin' ? 'Cmd+[' : 'Alt+Left', enabled: inBrowser, click: send('back') },
        { label: 'Forward', accelerator: process.platform === 'darwin' ? 'Cmd+]' : 'Alt+Right', enabled: inBrowser, click: send('forward') },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: A.nextTab, enabled: inBrowser, click: send('nextTab') },
        { label: 'Previous Tab', accelerator: A.previousTab, enabled: inBrowser, click: send('previousTab') },
        { type: 'separator' },
        // Numeric jump: ⌘⇧1..9 → tab in slot N (Chrome-like, but Shift so we don't clash with the
        // existing ⌘1/⌘2/⌘3 bulk shortcuts for login/fill/home).
        ...[1,2,3,4,5,6,7,8,9].map((n) => ({
          label: `Jump to Tab ${n}`,
          accelerator: `CmdOrCtrl+Shift+${n}`,
          enabled: inBrowser,
          visible: false,
          // Jump by visible position (Chrome-like: 1-8 = that tab, 9 = last). Slots are monotonic and
          // never reused, so matching on slot broke the moment any early tab was closed.
          click: () => { const t = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1]; if (t) selectTab(t.id); },
        })),
        {
          label: 'Reopen Last Closed Tab',
          accelerator: A.reopenClosed,
          enabled: inBrowser,
          click: () => reopenLastClosedTab(),
        },
        { type: 'separator' },
        // Dev-only entries. In a packaged release both are omitted entirely (not just hidden),
        // so neither the menu item nor its accelerator surface for end users.
        ...(app.isPackaged ? [] : [
          {
            label: 'Page Developer Tools',
            accelerator: process.platform === 'darwin' ? 'Alt+Cmd+I' : 'Ctrl+Shift+I',
            enabled: inBrowser,
            click: () => selectedTab()?.view.webContents.openDevTools({ mode: 'detach' }),
          },
          {
            label: 'Test Seat Matcher on This Tab…',
            enabled: inBrowser,
            click: () => win?.webContents.send('open-seat-test'),
          },
        ]),
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Proxy',
      submenu: [
        { label: 'Burn IP and Reload', accelerator: A.burn, enabled: can, click: send('burn') },
        {
          label: globalMute ? 'Unmute All Tabs' : 'Mute All Tabs',
          accelerator: A.muteAll,
          enabled: inBrowser,
          click: () => toggleGlobalMute(),
        },
        { label: 'Burn IP on All Tabs', accelerator: 'CmdOrCtrl+Alt+B', enabled: can, click: send('burnAll') },
        {
          label: selectedTab()?.proxy ? 'Switch to Local IP' : 'Switch to Proxy',
          accelerator: A.toggleProxy,
          enabled: can,
          click: send('toggleProxy'),
        },
        { type: 'separator' },
        {
          label: 'Check Pool & Remove Flagged IPs…',
          enabled: inBrowser && pool?.enabled && pool?.kind === 'list',
          click: async () => {
            const result = await scanProxyPool();
            if (result?.error) notify(result.error);
          },
        },
      ],
    },
    {
      label: 'Profiles',
      submenu: [
        { label: 'Autofill From Profile', accelerator: A.autofill, enabled: inBrowser, click: send('autofill') },
        {
          // These two accelerators are what wins over Chromium's own Cmd+1 / Cmd+2 (switch to tab N).
          // The click handler sends an IPC the renderer catches; the renderer then iterates its
          // multi-select set (or just the selected tab) and runs the same bulk action as the
          // in-renderer keyboard listener. Having both lets the shortcut work no matter whether the
          // TabSolo UI or a tab's page has focus.
          label: 'Auto-Login on Selected Tabs',
          accelerator: A.bulkAutoLogin,
          enabled: inBrowser,
          click: () => win?.webContents.send('bulk-shortcut', 'autoLogin'),
        },
        {
          label: 'Autofill + Submit on Selected Tabs',
          accelerator: A.bulkAutofillSubmit,
          enabled: inBrowser,
          click: () => win?.webContents.send('bulk-shortcut', 'autofillSubmit'),
        },
        {
          label: 'Go Home on Selected Tabs',
          accelerator: A.bulkHome,
          enabled: inBrowser,
          click: () => win?.webContents.send('bulk-shortcut', 'home'),
        },
        {
          label: 'Profiles Panel',
          accelerator: A.profilesPanel,
          enabled: inBrowser,
          click: () => win.webContents.send('toggle-panel', 'profiles'),
        },
        { type: 'separator' },
        {
          label: 'Check All Account Logins',
          enabled: inBrowser,
          click: async () => {
            notify(`Checking ${profiles.filter(inActiveGroup).length} account(s)…`);
            const { results } = await runAccountHealthCheck();
            const inCount = results.filter((r) => r.status === 'in').length;
            const outCount = results.filter((r) => r.status === 'out').length;
            notify(`Logged in: ${inCount} · Logged out: ${outCount} · Unknown: ${results.length - inCount - outCount}`);
          },
        },
        { type: 'separator' },
        { label: 'Import Profiles (CSV)…', click: () => importProfilesFile().then((result) => result && win?.webContents.send('profiles-imported', result)) },
        { label: 'Import From Google Sheet…', enabled: inBrowser, click: () => win.webContents.send('open-sheet-import') },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  lastStateJSON = '';
  menuKey = '';
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 760,
    minHeight: 480,
    title: 'TabSolo',
    icon: APP_ICON,               // the window / taskbar / alt-tab icon on Windows and Linux
    backgroundColor: '#0a0a0b',
    frame: true,                  // explicit so Windows draws its standard min / max / close controls
    autoHideMenuBar: false,       // keep the menu bar visible on Windows so File / Window menus are reachable
    minimizable: true,
    maximizable: true,
    closable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true },
  });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.once('did-finish-load', updateWindowTitle);
  win.on('resize', layout);
  win.on('focus', () => win.flashFrame(false));
  win.on('closed', () => {
    win = null;
  });
  // The chrome UI is local and never navigates. The only windows it opens are the order notes: small
  // blank windows that float over the page, which the UI fills in itself (see renderOrderNote in app.js).
  win.webContents.setWindowOpenHandler(({ url, frameName }) => (url === 'about:blank' && /^order-note-\d+$/.test(frameName)
    ? { action: 'allow', overrideBrowserWindowOptions: { parent: win, show: false, frame: false, width: ORDER_NOTE_WIDTH, height: 200, minWidth: 220, minHeight: 30, skipTaskbar: true, minimizable: false, maximizable: false, fullscreenable: false } }
    : { action: 'deny' }));
  win.webContents.on('did-create-window', (note, { frameName }) => {
    orderNotes.set(frameName, note);
    // The first starts at the top right of the page and each further one to the left of the one
    // before, so two orders show side by side; after that a note stays where it is dragged.
    const page = win.getContentBounds();
    const index = Number(frameName.split('-').pop());
    const x = page.x + page.width - ORDER_NOTE_WIDTH - 24 - index * (ORDER_NOTE_WIDTH + 12);
    // Past what fits across the page they overlap at its left edge, each a step lower so every title bar shows.
    note.setPosition(Math.max(page.x + 8, x), page.y + insets.top + 16 + (x < page.x + 8 ? index * 32 : 0));
    note.on('closed', () => { if (orderNotes.get(frameName) === note) orderNotes.delete(frameName); });
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // Bugs in the app's own interface. Tabs are separate web contents, so websites' errors never come through here.
  win.webContents.on('console-message', (event) => { if (event.level === 'error') telemetryClient?.trackError(event.message, { kind: 'ui' }); });
  win.webContents.on('render-process-gone', (_event, details) => telemetryClient?.trackError(`Interface process stopped: ${details.reason}`, { kind: 'crash' }));
  // Right-click context menu for the TabSolo UI itself (address bar, notes, profile forms,
  // settings fields). Without this, right-click on an input in the chrome does nothing. Mirrors
  // what we already give page content: Cut / Copy / Paste / Select All, with edit-flag gating.
  win.webContents.on('context-menu', (_event, params) => {
    const t = [];
    if (params.isEditable) {
      t.push(
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText && params.selectionText.trim()) {
      t.push({ role: 'copy' });
    } else {
      return; // nothing meaningful to show on a blank area of the chrome
    }
    Menu.buildFromTemplate(t).popup({ window: win });
  });
  updateMenu();
}

// ─────────────────────────────────────────────── Licensing + telemetry
// A valid license is required before the main window opens. If none is cached, a login window
// takes the user through activation; cached tokens let the app launch offline for up to 7 days.
// Telemetry is a thin event stream — fire-and-forget, batched to disk, flushed to the API every
// 60s. TABSOLO_API_BASE overrides the server URL when running from source.

let licenseClient = null;
let telemetryClient = null;

function getLicenseApiBase() {
  // Source runs only: in an installed build this would let a fake server approve any key.
  return (!app.isPackaged && process.env.TABSOLO_API_BASE) || 'https://tabsolo-api.abdulsamad-laghari1.workers.dev';
}

function initLicenseAndTelemetry() {
  if (licenseClient && telemetryClient) return;
  const dataDir = app.getPath('userData');
  const appVersion = app.getVersion();
  licenseClient = createLicenseClient({ apiBase: getLicenseApiBase(), dataDir, appVersion });
  telemetryClient = createTelemetryClient({
    apiBase: getLicenseApiBase(),
    dataDir,
    appVersion,
    deviceId: licenseClient.deviceId,
    getLicenseKey: () => licenseClient.currentLicenseKey(),
    getToken: () => licenseClient.currentToken(),
    isEnabled: () => settings?.telemetryEnabled !== false,
  });
  telemetryClient.start();

  // Pipe uncaught errors into the telemetry queue.
  process.on('uncaughtException', (err) => telemetryClient?.trackError(err, { kind: 'crash' }));
  process.on('unhandledRejection', (reason) => telemetryClient?.trackError(reason, { kind: 'crash' }));
}

// Shows the login window and resolves once the user successfully activates (or `null` on quit).
function showLoginWindow({ reason = 'no_license' } = {}) {
  return new Promise((resolve) => {
    const loginWin = new BrowserWindow({
      width: 500, height: 640, resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      title: 'TabSolo — Activate',
      backgroundColor: '#0a0b0f',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      webPreferences: {
        preload: path.join(__dirname, 'license', 'login-preload.js'),
        contextIsolation: true, sandbox: false, nodeIntegration: false,
      },
    });
    loginWin.setMenuBarVisibility(false);
    loginWin.loadFile(path.join(__dirname, 'license', 'login.html'));
    if (reason && reason !== 'no_license') {
      loginWin.webContents.once('did-finish-load', () => {
        const msg = reason === 'revoked' ? 'This license was revoked. Please activate a different key.'
                  : reason === 'device_revoked' ? 'This device was removed from the license. Re-activate to continue.'
                  : reason === 'plan_ended' ? 'Your free license has ended. Start a subscription or enter a license key to keep using TabSolo.'
                  : reason === 'device_mismatch' ? 'This license was activated on a different computer. Enter your key to activate it here.'
                  : reason === 'expired' ? 'This license or subscription has ended. Subscribe again or activate another key.'
                  : reason === 'expired_offline' ? 'Offline grace period expired. Reconnect to re-validate.'
                  : null;
        if (msg) loginWin.webContents.executeJavaScript(
          `(() => { const s = document.getElementById('status'); if (s) { s.className = 'status err'; s.textContent = ${JSON.stringify(msg)}; } })()`,
        ).catch(() => {});
      });
    }
    ipcMain.once('license:proceed', () => { try { loginWin.close(); } catch {} resolve(true); });
    loginWin.on('closed', () => resolve(false));
  });
}

ipcMain.handle('license:device-info', () => ({
  deviceId: licenseClient?.deviceId || 'unknown',
  deviceLabel: licenseClient?.deviceLabel || 'unknown device',
}));

ipcMain.handle('license:activate', async (_event, key) => {
  if (!licenseClient) return { ok: false, error: 'not_ready' };
  const result = await licenseClient.activate(key);
  if (result.ok) telemetryClient?.trackEvent('license.activated', { plan: result.plan });
  else telemetryClient?.trackEvent('license.activation_failed', { reason: result.error });
  return result;
});

ipcMain.handle('license:subscribe', async () => {
  if (!licenseClient) return { ok: false, error: 'not_ready' };
  const result = await licenseClient.subscribe((url) => shell.openExternal(url));
  if (result.ok) telemetryClient?.trackEvent('license.subscribed', { plan: result.plan });
  return result;
});

ipcMain.handle('license:portal', async () => {
  const result = await licenseClient.portalUrl();
  if (result.ok) shell.openExternal(result.url);
  return { ok: result.ok, error: result.error };
});

ipcMain.handle('license:info', () => ({
  key: licenseClient?.currentLicenseKey() || null,
  plan: licenseClient?.currentPlan() || null,
  dev: !app.isPackaged, // run from source (npm start): our own tools show whatever the license plan
  deviceId: licenseClient?.deviceId || null,
}));

ipcMain.handle('license:deactivate', async () => {
  const result = await licenseClient.deactivate();
  if (!result.ok) return result;
  telemetryClient?.trackEvent('license.deactivated');
  // Back to the license gate.
  setImmediate(() => { app.relaunch(); app.quit(); });
  return result;
});

app.whenReady().then(async () => {
  // macOS takes its dock icon from the app bundle, which is Electron's default in dev and whenever
  // the OS icon cache is stale; setting it here makes the running app always show TabSolo.
  if (process.platform === 'darwin' && !APP_ICON.isEmpty()) { try { app.dock.setIcon(APP_ICON); } catch {} }
  loadSettings();
  loadUAMetadata();
  initLicenseAndTelemetry();

  // License gate — if no valid license, show the login window first and loop until the user
  // either activates successfully or quits the window. The e2e tests set TABSOLO_SKIP_LICENSE=1
  // to bypass this (dev-only; packaged builds ignore the var).
  const skipLicense = !app.isPackaged && process.env.TABSOLO_SKIP_LICENSE === '1';
  let licenseResult = skipLicense
    ? { ok: true, plan: 'dev', source: 'skip' }
    : await licenseClient.validateAtStartup();
  while (!licenseResult.ok) {
    const activated = await showLoginWindow({ reason: licenseResult.reason });
    if (!activated) { app.quit(); return; }
    licenseResult = await licenseClient.validateAtStartup();
  }
  telemetryClient?.trackEvent('app.launch', { plan: licenseResult.plan, source: licenseResult.source });

  // Re-validate every 6 hours so revocations propagate without a restart.
  setInterval(async () => {
    const r = await licenseClient.validateAtStartup();
    if (!r.ok) {
      telemetryClient?.trackEvent('license.lost', { reason: r.reason });
      dialog.showMessageBox({ type: 'error', message: 'TabSolo license is no longer valid', detail: `Reason: ${r.reason}. The app will close.` });
      app.quit();
    }
  }, 6 * 60 * 60 * 1000).unref?.();

  // Older builds set one computer-wide timezone (and restarted into it). Put that back: each tab now
  // follows its own proxy inside the page, so this computer's clock is left alone.
  if (settings.clockZone) {
    settings.clockZone = null;
    persistSettings();
  }
  clockZone = null;
  await restoreWindowsClock();
  await Promise.all([loadProfiles(), loadSyncCredentials(), loadPortalSettings(), loadDiscoveryKey(), loadTextChestKey()]);
  // Only with the accounts loaded: an unreadable profiles file must never look like "no accounts".
  if (profiles.length > 0) await removeOrphanPartitions();
  createWindow();
  startupDone = true;
  startAutoUpdater();
  ensureActiveGroup();
  // The order watcher starts with a browsing session (see startSession), not here — on the launcher
  // there's no pool yet, so opening a tab would throw and the order would retry-loop forever.
  // Restarted to set the clock: continue the launch the user started.
  if (settings.pendingLaunch) {
    settings.pendingLaunch = false;
    persistSettings();
    win.webContents.once('did-finish-load', () => {
      startSession(config).catch((error) => notify(error.message || 'Could not start the session.'));
    });
  }
});

// Windows: put the computer's own timezone back.
app.on('will-quit', () => {
  if (process.platform !== 'win32' || !settings?.restoreZone || CLOCK_LOG) return;
  try {
    execFileSync('tzutil', ['/s', settings.restoreZone], { windowsHide: true, timeout: 15000 });
    settings.restoreZone = null;
    persistSettings();
  } catch {}
});

/**
 * Auto-update from GitHub Releases. User data (profiles, snippets, session partitions) lives in the
 * userData directory, which the installer never touches — nothing is deleted on update. Only packaged
 * builds talk to the update server; a dev `electron .` run reports "unsupported" instead.
 *
 * The latest status is kept here (not only pushed to the window) so Settings can show it whenever it
 * opens, including a check that finished before the window had loaded.
 */
const UPDATE_CHECK_INTERVAL = 2 * 60 * 60 * 1000;
const SETTINGS_DEFAULTS = { autoDownload: true, notifyUpdates: true, matchProxyTimezone: true, nativePageAPIs: false, autoOpenOrders: false, telemetryEnabled: true, humanInput: true, seatPrices: true, ordersPage: false, orderAlarm: true, alertSound: true, throttleBackground: true, freshStart: false };
let settings = { ...SETTINGS_DEFAULTS };
let autoUpdater = null;
let updateStatus = { kind: 'idle' };
let lastChecked = null;
let manualCheck = false;
let notifiedVersion = null;
// macOS refuses to install an update into an unsigned app, and the Windows portable .exe can't
// replace itself, so those builds never download in the background: they open the download page.
const CAN_SELF_INSTALL = process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_DIR;
const RELEASES_URL = 'https://github.com/abdulsamad2/tabsolo/releases/latest';

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataPath('settings.json'), 'utf8'));
    settings = Object.fromEntries(Object.entries(SETTINGS_DEFAULTS)
      .map(([key, fallback]) => [key, typeof saved[key] === 'boolean' ? saved[key] : fallback]));
    settings.activeGroup = typeof saved.activeGroup === 'string' ? saved.activeGroup : null;
    settings.clockZone = typeof saved.clockZone === 'string' ? saved.clockZone : null;
    settings.restoreZone = typeof saved.restoreZone === 'string' ? saved.restoreZone : null;
    settings.pendingLaunch = saved.pendingLaunch === true;
    settings.groupNames = saved.groupNames && typeof saved.groupNames === 'object'
      ? Object.fromEntries(Object.entries(saved.groupNames).filter(([, v]) => typeof v === 'string'))
      : {};
  } catch {
    settings = { ...SETTINGS_DEFAULTS, activeGroup: null, groupNames: {}, clockZone: null, restoreZone: null, pendingLaunch: false };
  }
}

function saveSettings(input) {
  for (const key of Object.keys(SETTINGS_DEFAULTS)) {
    if (typeof input?.[key] === 'boolean') settings[key] = input[key];
  }
  writeData('settings.json', settings);
  if (typeof input?.matchProxyTimezone === 'boolean') clockSettingChanged();
  // Fresh start switched off: the accounts that are open now are kept too, not only the ones signed in later.
  if (input?.freshStart === false) for (const ses of new Set(tabs.map((t) => t.view?.webContents.session).filter(Boolean))) keepLoginsSoon(ses);
  if (typeof input?.throttleBackground === 'boolean') updateTabThrottling();
  if (typeof input?.autoOpenOrders === 'boolean' || typeof input?.ordersPage === 'boolean') {
    if ((settings.ordersPage || settings.autoOpenOrders) && mode === 'browser') startLiveOrders();
    else stopLiveOrders();
  }
  if (autoUpdater) {
    autoUpdater.autoDownload = CAN_SELF_INSTALL && settings.autoDownload;
    // Turning auto-download on while an update is waiting: fetch it now.
    if (settings.autoDownload && updateStatus.kind === 'available') autoUpdater.downloadUpdate().catch(() => {});
  }
  return updateInfo();
}

function updateInfo() {
  return { version: app.getVersion(), supported: Boolean(autoUpdater), settings: { ...settings }, status: updateStatus, lastChecked };
}

/** First line of an updater error, without the HTTP headers / stack electron-updater appends. */
function shortError(error) {
  return String(error?.message ?? error ?? 'Unknown error').split('\n')[0].slice(0, 200);
}

function setUpdateStatus(status) {
  updateStatus = { ...status, manual: manualCheck };
  if (['up-to-date', 'error', 'available', 'downloaded'].includes(status.kind)) lastChecked = Date.now();
  if (['up-to-date', 'error', 'downloaded'].includes(status.kind)) manualCheck = false;
  win?.webContents.send('update-status', updateInfo());
  const ready = CAN_SELF_INSTALL
    ? status.kind === 'downloaded' || (status.kind === 'available' && !settings.autoDownload)
    : status.kind === 'available';
  const key = `${status.kind}:${status.version}`;
  if (ready && settings.notifyUpdates && notifiedVersion !== key) {
    notifiedVersion = key;
    promptUpdate(status);
  }
}

/** Asks the user to act on an update: restart to install, download it, or open the download page. */
async function promptUpdate(status) {
  const downloaded = status.kind === 'downloaded';
  const options = {
    type: 'info',
    title: 'TabSolo update',
    message: downloaded ? `TabSolo ${status.version} is ready to install` : `TabSolo ${status.version} is available`,
    detail: downloaded
      ? 'Restart TabSolo to finish updating. Your profiles, tabs and settings are kept.'
      : CAN_SELF_INSTALL
        ? 'Download it now? You\'ll be asked to restart when it\'s ready.'
        : process.platform === 'darwin'
          ? 'Download the new version and drag it into Applications, replacing this one. Your profiles and settings are kept.'
          : 'Download the new version and replace this TabSolo.exe. Your profiles and settings are kept.',
    buttons: [downloaded ? 'Restart now' : CAN_SELF_INSTALL ? 'Download' : 'Open download page', 'Later'],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  if (response !== 0) return;
  if (downloaded) setImmediate(() => autoUpdater.quitAndInstall());
  else if (CAN_SELF_INSTALL) autoUpdater.downloadUpdate().catch((error) => setUpdateStatus({ kind: 'error', message: shortError(error) }));
  else shell.openExternal(RELEASES_URL);
}

async function checkForUpdates({ manual = false } = {}) {
  if (!autoUpdater) return updateInfo();
  if (['checking', 'progress'].includes(updateStatus.kind)) return updateInfo();
  if (updateStatus.kind === 'downloaded') return updateInfo();
  manualCheck = manual;
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    setUpdateStatus({ kind: 'error', message: shortError(error) });
  }
  return updateInfo();
}

function startAutoUpdater() {
  loadSettings();
  ipcMain.handle('update:get-info', () => updateInfo());
  ipcMain.handle('update:check-now', () => checkForUpdates({ manual: true }));
  ipcMain.handle('update:download', () => {
    if (!CAN_SELF_INSTALL) shell.openExternal(RELEASES_URL);
    else if (autoUpdater && updateStatus.kind === 'available') {
      autoUpdater.downloadUpdate().catch((error) => setUpdateStatus({ kind: 'error', message: shortError(error) }));
    }
    return updateInfo();
  });
  ipcMain.handle('update:install-now', () => {
    if (autoUpdater && updateStatus.kind === 'downloaded') setImmediate(() => autoUpdater.quitAndInstall());
  });
  ipcMain.handle('settings:save', (_event, input) => saveSettings(input));
  ipcMain.on('browser:native-page-apis', (event) => {
    event.returnValue = settings.nativePageAPIs;
  });


  if (!app.isPackaged) {
    updateStatus = { kind: 'unsupported' };
    return;
  }
  try { autoUpdater = require('electron-updater').autoUpdater; }
  catch {
    updateStatus = { kind: 'unsupported' };
    return;
  }
  // Fully offline-friendly: an unreachable update server does not break the app.
  autoUpdater.autoDownload = CAN_SELF_INSTALL && settings.autoDownload;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (error) => setUpdateStatus({ kind: 'error', message: shortError(error) }));
  autoUpdater.on('checking-for-update', () => setUpdateStatus({ kind: 'checking' }));
  autoUpdater.on('update-available', (info) => setUpdateStatus({ kind: 'available', version: info.version, downloading: autoUpdater.autoDownload }));
  autoUpdater.on('update-not-available', () => setUpdateStatus({ kind: 'up-to-date' }));
  autoUpdater.on('download-progress', (p) => setUpdateStatus({ kind: 'progress', version: updateStatus.version, percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => setUpdateStatus({ kind: 'downloaded', version: info.version }));
  // Initial check on startup, then every 2 hours.
  checkForUpdates();
  setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL);
}

app.on('window-all-closed', () => {
  // Keep the saved tabs so the next launch (or macOS dock reactivate) can still offer to restore them.
  endSession({ keepSnapshot: true }).finally(() => { if (process.platform !== 'darwin') app.quit(); });
});

// Quitting with the window still open (Cmd+Q, the menu) skips window-all-closed; the fresh-start wipe
// must still finish before the process goes.
let quitAfterWipe = false;
app.on('before-quit', (event) => {
  if (quitAfterWipe || settings?.freshStart !== true || tabs.length === 0) return;
  event.preventDefault();
  endSession({ keepSnapshot: true }).finally(() => { quitAfterWipe = true; app.quit(); });
});

// macOS also fires activate at launch, while startup is still checking the license and loading
// accounts. Opening a window then skipped the license gate, showed a start screen without the
// accounts, raced the update:* handlers, and left a second window once startup finished.
let startupDone = false;
app.on('activate', () => {
  if (startupDone && !win) {
    mode = 'launcher';
    createWindow();
  }
});
