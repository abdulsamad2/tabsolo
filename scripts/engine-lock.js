'use strict';

// Guards the browser engine: what websites can see (fingerprint, headers, clock, storage, permissions),
// sessions and proxies, and the login typing. Runs in `npm test` and before every build. See AGENTS.md.
//   node scripts/engine-lock.js                     check
//   node scripts/engine-lock.js --accept "reason"   the owner approved an engine change: record it

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const LOCK = path.join(__dirname, 'engine-lock.json');

const FILES = ['src/stealth-preload.js', 'src/clock.js', 'src/proxy.js', 'src/platform-session.js', 'scripts/fuses.js'];

// Top-level functions and constants inside files that also hold ordinary features.
const BLOCKS = {
  'src/main.js': `
    CHROME_FULL_VERSION CHROME_MAJOR_VERSION UA_OS_TOKEN CLEAN_USER_AGENT GREASE_CHARS GREASE_BRAND GREASE_VERSION
    CH_BRANDS CH_FULL_BRANDS chHeader CH_UA_BRANDS CH_UA_FULL CH_UA_PLATFORM PAGE_LANGUAGES STEALTH_PRELOAD
    partitionSeed stealthifySession
    SHARED_PARTITION SHEETS_PARTITION MAX_PROXY_AUTH_ATTEMPTS profilePartition pinPoolProxy accountProxy nextAccountProxy
    ensureProfileSession profileSessionFor applyProxy newPartition releasePartition freshStartApplies forgetSessions
    KEPT_COOKIE_SECONDS keepLoginsSoon keepLogins setSessionProxy burnIP moveTabToSession setProfile clearProfileCookies
    clearCookiesOnTabs clearThisTab wipeSession removeOrphanPartitions
    createTab createView loadInTab loadWhenReady
    zoneOf REGION_ZONES validZone fetchJSONVia noteClockSkew proxyZone clockSettingChanged fallbackZone preparePageClock
    pushPageZone setPageZone reapplyPageClock
    attachPageDebugger UA_HINTS asBrands loadUAMetadata WORKER_ATTACH IFRAME_ATTACH uaOverride prepareFrameTarget
    CHROME_STORAGE reportChromeStorage pushPageUA prepareChildTarget
    KNOWN_LOGIN_URLS loginURLForTab openSignInPage autoLogin runAutoLogin pollForOTP insertOTP autofill autofillAndSubmit
    HUMAN_WORLD inHumanWorld pointAt pressAt typePlanned inTurn spaced submitForm waitForLoad
    app.on('login',`,
  'src/profiles.js': 'pageAutofill pageCardDigits pageSubmit pageInputStep chooseShownCard buildAutofillScript buildSubmitScript buildInputStepScript buildCardDigitsScript',
};

// Calls that change what a website sees, wherever in src/ they are written.
const SENSITIVE = /commandLine|userAgentFallback|setUserAgent|webRequest|onBefore(Send|Request)|onHeadersReceived|setPermission|setDevicePermission|debugger\.(attach|detach|sendCommand)|Emulation\.|Target\.setAutoAttach|setProxy\(|fromPartition\(|nodeIntegration|contextIsolation|webSecurity|sandbox:|additionalArguments|preload:|exposeInMainWorld|executeInMainWorld|native-page-apis|settings\.(nativePageAPIs|matchProxyTimezone|humanInput)/;

const ENGINE_SETTINGS = ['matchProxyTimezone', 'nativePageAPIs', 'humanInput', 'throttleBackground', 'freshStart', 'seatPrices'];

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
/** Code only: blank lines and whole-line comments may change freely. */
const code = (text) => text.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line && !/^\s*(\/\/|\/?\*)/.test(line)).join('\n');
const hash = (text) => crypto.createHash('sha256').update(code(text)).digest('hex').slice(0, 16);

/** The top-level declaration `name`: its first line, then every blank, indented or closing line after it. */
function block(source, name) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => (name.includes('(') ? line.startsWith(name) : new RegExp(`^(async function|function|const|let) ${name}\\b`).test(line)));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^(\s|[}\])\`]|$)/.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

function sourceFiles(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(file) : file.endsWith('.js') ? [file] : [];
  }).sort();
}

/** Every guarded part → its hash. `load` is replaced in the test. */
function fingerprint(load = read) {
  const parts = {};
  for (const file of FILES) parts[file] = hash(load(file));
  for (const [file, names] of Object.entries(BLOCKS)) {
    const source = load(file);
    for (const name of names.trim().split(/\s+/)) {
      const found = block(source, name);
      parts[`${file} › ${name}`] = found === null ? 'missing' : hash(found);
    }
  }
  for (const file of sourceFiles('src')) {
    const calls = code(load(file)).split('\n').map((line) => line.trim()).filter((line) => SENSITIVE.test(line));
    if (calls.length) parts[`${file} › browser calls`] = hash(calls.sort().join('\n'));
  }
  const defaults = block(load('src/main.js'), 'SETTINGS_DEFAULTS') ?? '';
  for (const key of ENGINE_SETTINGS) parts[`default setting ${key}`] = defaults.match(new RegExp(`\\b${key}: (\\w+)`))?.[1] ?? 'missing';
  parts['electron version'] = JSON.parse(load('package-lock.json')).packages['node_modules/electron'].version;
  return parts;
}

/** Names of the guarded parts that differ from the lock. */
function changes(load) {
  const locked = JSON.parse(fs.readFileSync(LOCK, 'utf8')).parts;
  const now = fingerprint(load);
  return [...new Set([...Object.keys(locked), ...Object.keys(now)])].filter((part) => locked[part] !== now[part]);
}

module.exports = { changes };

if (require.main === module) {
  const at = process.argv.indexOf('--accept');
  if (at > 0) {
    const reason = process.argv[at + 1]?.trim();
    if (!reason) { console.error('Say what the owner approved: --accept "reason"'); process.exit(1); }
    const parts = fingerprint();
    const missing = Object.keys(parts).filter((part) => parts[part] === 'missing');
    if (missing.length) { console.error(`Not found (renamed? update scripts/engine-lock.js):\n  ${missing.join('\n  ')}`); process.exit(1); }
    fs.writeFileSync(LOCK, `${JSON.stringify({ approved: reason, version: JSON.parse(read('package.json')).version, parts }, null, 2)}\n`);
    console.log(`Engine locked: ${Object.keys(parts).length} parts.`);
  } else {
    const changed = changes();
    if (changed.length) {
      console.error(`ENGINE LOCK: these parts changed and must not, unless the owner asked for exactly this:\n  ${changed.join('\n  ')}\nUndo the change. See AGENTS.md.`);
      process.exit(1);
    }
    console.log('Engine lock: unchanged.');
  }
}
