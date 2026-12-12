'use strict';

// How Google Chrome writes a request, for the parts Electron writes differently. Every order and value
// here was read on the wire from Chrome 158 beside this app's Electron, over HTTP/2 (2026-12-12).

const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const BRAND_ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

/**
 * Chrome's brand list for a version, as [brand, version] pairs (Chromium's user_agent_utils.cc): a made-up
 * brand whose punctuation and version follow the major version, then Chromium and Google Chrome, in one
 * of six orders that the major version picks too.
 */
function chromeBrands(fullVersion) {
  const major = Number(fullVersion.split('.')[0]);
  const grease = `Not${GREASE_CHARS[major % 11]}A${GREASE_CHARS[(major + 1) % 11]}Brand`;
  const greaseVersion = ['8', '99', '24'][major % 3];
  const order = BRAND_ORDERS[major % 6];
  const place = (list) => list.reduce((placed, item, i) => { placed[order[i]] = item; return placed; }, []);
  return {
    brands: place([[grease, greaseVersion], ['Chromium', String(major)], ['Google Chrome', String(major)]]),
    fullVersionList: place([[grease, `${greaseVersion}.0.0.0`], ['Chromium', fullVersion], ['Google Chrome', fullVersion]]),
  };
}

/**
 * One request's headers as Chrome sends them: its values, in its order. `given` is what Electron is about
 * to send, `id` is { userAgent, hints (Map of the three low client hints), fullVersionList, acceptLanguage },
 * `redirected` says this request follows a redirect of the same navigation.
 * Electron's own order is Chrome's but for these:
 *  - a navigation leaves without the three client hints. Chrome puts them first, and after a redirect
 *    takes them off and adds them again for the new address, which leaves them behind Sec-Fetch-Dest;
 *  - a script's own headers can come out in another order than Chrome's (see refillScriptHeaders);
 *  - the debugger's language override writes Accept-Language among the page's own headers, where Chrome's
 *    network stack adds it after Accept-Encoding;
 *  - the same override moves a worker script's User-Agent ahead of its Sec-Fetch headers;
 *  - this app's site-icon request names its own mode and destination, which leaves Sec-Fetch-Site behind
 *    them, and to another site it lacks Chrome's note that the site's cookies come along.
 * Everything else stays where Chromium put it. Moving the hints to the front of every request, as this
 * did until 1.0.16, is an order Chrome never sends, and Chrome sends a worker's requests without hints.
 * Not covered: a request a service worker sends again for its page, and the detailed hints a site asks
 * for with Accept-CH, which Electron never sends.
 */
function requestHeaders(given, url, id, redirected = false) {
  const read = (name) => { for (const key in given) if (key.toLowerCase() === name) return given[key]; };
  const dest = read('sec-fetch-dest');
  const workerScript = dest === 'worker' || dest === 'sharedworker';
  const hintless = url.startsWith('https://') && read('sec-fetch-mode') === 'navigate' && !read('sec-ch-ua');
  const out = hintless && !redirected ? [...id.hints] : [];
  let language, languageAt, agent;
  for (const [key, value] of Object.entries(given)) {
    const lower = key.toLowerCase();
    // A page that sets another Accept-Language itself keeps it where it is, as in Chrome.
    if (lower === 'accept-language' && value === id.acceptLanguage) { language = [key, value]; languageAt = out.length; }
    else if (lower === 'user-agent' && workerScript) agent = [key, id.userAgent];
    else out.push([key, lower === 'user-agent' ? id.userAgent : id.hints.get(lower) ?? (lower === 'sec-ch-ua-full-version-list' ? id.fullVersionList : value)]);
  }
  const at = (name) => { const index = out.findIndex(([key]) => key.toLowerCase() === name); return index < 0 ? out.length : index; };
  if (hintless && redirected) out.splice(at('sec-fetch-dest') + 1, 0, ...id.hints);
  if (dest === 'image' && at('sec-fetch-mode') < at('sec-fetch-site')) out.splice(at('sec-fetch-mode'), 0, ...out.splice(at('sec-fetch-site'), 1));
  if (dest === 'image' && read('sec-fetch-mode') === 'no-cors' && read('sec-fetch-site') === 'cross-site' && !read('sec-fetch-storage-access')) {
    out.splice(at('sec-fetch-dest') + 1, 0, ['Sec-Fetch-Storage-Access', 'active']);
  }
  if (language && dest === 'empty') refillScriptHeaders(out, languageAt);
  if (agent) out.splice(at('accept-encoding'), 0, agent);
  if (language) out.splice(at('cookie'), 0, language);
  return Object.fromEntries(out);
}

// ---- Where a script's own headers go ----
//
// Blink keeps a request's headers in a hash table and sends them in table order, which is why a script's
// headers land between the client hints. The debugger's language override puts Accept-Language into that
// table too: one header more than Chrome has. Taking it out again is enough while both tables are the
// same size, but a table doubles when it gets half full, so where Chrome's holds 3, 7 or 15 headers ours
// has already doubled and its order is another one. Ticketmaster's bot check sends exactly that: three
// x-kpsdk headers beside the browser's four. Such a table is filled again here as Chrome fills it.
// shortcut: Chromium 156's string hash and table, ported by hand (rapidhash through CaseFoldingHashReader,
// 24 bits kept; WTF::HashTable: 8 slots, doubles at half full, triangular probing). Every refill is first
// checked against the order the request really came in, so an engine that changes either is left alone.

const MASK64 = (1n << 64n) - 1n;
const [SECRET0, SECRET1, SECRET2] = [0x2d358dccaa6c78a5n, 0x8bb84b93962eacc9n, 0x4b33a62ed433d4a3n];
const multiply = (a, b) => { const product = a * b; return [product & MASK64, product >> 64n]; };
const mix = (a, b) => { const [low, high] = multiply(a, b); return low ^ high; };

/** Blink's hash of a header name: the name in lower case, read as 16-bit characters. */
function headerHash(name) {
  const c = Array.from(name.toLowerCase(), (char) => BigInt(char.charCodeAt(0)));
  const read32 = (i) => c[i] | (c[i + 1] << 16n);
  const read64 = (i) => c[i] | (c[i + 1] << 16n) | (c[i + 2] << 32n) | (c[i + 3] << 48n);
  const length = BigInt(c.length * 2);
  let seed = 0xbdd89aa982704029n;
  seed ^= mix(seed ^ SECRET0, SECRET1) ^ length;
  let a, b, at = 0, left = c.length * 2;
  if (left <= 16) {
    if (left >= 4) {
      const last = (left - 4) / 2, step = ((left & 24) >> (left >> 3)) / 2;
      a = (read32(0) << 32n) | read32(last);
      b = (read32(step) << 32n) | read32(last - step);
    } else { a = c[0] ?? 0n; b = 0n; }
  } else {
    if (left > 48) {
      let seed1 = seed, seed2 = seed;
      do {
        seed = mix(read64(at) ^ SECRET0, read64(at + 4) ^ seed);
        seed1 = mix(read64(at + 8) ^ SECRET1, read64(at + 12) ^ seed1);
        seed2 = mix(read64(at + 16) ^ SECRET2, read64(at + 20) ^ seed2);
        at += 24; left -= 48;
      } while (left >= 48);
      seed ^= seed1 ^ seed2;
    }
    if (left > 16) {
      seed = mix(read64(at) ^ SECRET2, read64(at + 4) ^ seed ^ SECRET1);
      if (left > 32) seed = mix(read64(at + 8) ^ SECRET2, read64(at + 12) ^ seed);
    }
    a = read64(at + (left - 16) / 2);
    b = read64(at + (left - 8) / 2);
  }
  [a, b] = multiply(a ^ SECRET1, b ^ seed);
  return Number(mix(a ^ SECRET0 ^ length, b ^ SECRET1) & 0xffffffn) || 0x800000;
}

/** The order Blink sends header `names` in after they entered its table one by one in the order given. */
function tableOrder(names) {
  const put = (slots, name) => {
    const mask = slots.length - 1;
    let slot = headerHash(name) & mask;
    for (let probe = 1; slots[slot] !== undefined; probe++) slot = (slot + probe) & mask;
    slots[slot] = name;
  };
  let slots = new Array(8), count = 0;
  for (const name of names) {
    put(slots, name);
    if (++count * 2 < slots.length) continue;
    const bigger = new Array(slots.length * 2);
    for (const moved of slots) if (moved !== undefined) put(bigger, moved);
    slots = bigger;
  }
  return slots.filter((name) => name !== undefined);
}

const ENGINE_HEADERS = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'user-agent']; // as Blink adds them, after the script's own

/** Puts the table part of `out` (a fetch or XMLHttpRequest, Accept-Language already taken from `languageAt`) in Chrome's order. */
function refillScriptHeaders(out, languageAt) {
  const names = out.map(([key]) => key.toLowerCase());
  const start = names[0] === 'content-length' ? 1 : 0;
  let end = names.findIndex((name) => name === 'origin' || name === 'sec-fetch-site');
  if (end > 0 && names[end - 1] === 'accept' && out[end - 1][1] === '*/*') end--; // added after the table, when the script named none
  if (languageAt < start || languageAt > end || ![3, 7, 15].includes(end - start)) return;
  const table = names.slice(start, end);
  const came = [...names.slice(start, languageAt), 'accept-language', ...names.slice(languageAt, end)].join();
  const engine = ENGINE_HEADERS.filter((name) => table.includes(name));
  const own = table.filter((name) => !engine.includes(name));
  // fetch() hands its headers over sorted by name; XMLHttpRequest in an order of its own, tried as they came.
  for (const entered of [[...own].sort(), own]) {
    if (tableOrder([...entered, ...engine, 'accept-language']).join() !== came) continue;
    const entries = new Map(out.slice(start, end).map((entry) => [entry[0].toLowerCase(), entry]));
    out.splice(start, end - start, ...tableOrder([...entered, ...engine]).map((name) => entries.get(name)));
    return;
  }
}

// shortcut: Chromium 156's Accept for an image, copied here; the end-to-end test compares it with a page's own image request, so an Electron upgrade that changes it fails there.
const IMAGE_ACCEPT = 'image/jxl,image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';

/**
 * The headers Chrome sends for a page's icon, in order, as [name, value] pairs: an image request made by
 * that page. Electron reads Sec-Fetch-Mode and Sec-Fetch-Dest as the request's mode and destination.
 * The referrer follows Chrome's default rule: the whole address to the page's own origin, the origin
 * alone to another, nothing from https to http. A page with a stricter rule of its own is not known here.
 */
function iconRequestHeaders(iconURL, pageURL, id) {
  const icon = new URL(iconURL);
  const page = /^https?:/.test(pageURL) ? new URL(pageURL) : null;
  const secure = icon.protocol === 'https:'; // Chrome sends client hints over https only
  const hint = (name) => (secure ? [[name, id.hints.get(name)]] : []);
  const referrer = !page || (page.protocol === 'https:' && !secure) ? [] : [['Referer', page.origin === icon.origin ? page.href.split('#')[0] : `${page.origin}/`]];
  return [
    ...hint('sec-ch-ua-platform'), ['User-Agent', id.userAgent], ...hint('sec-ch-ua'), ...hint('sec-ch-ua-mobile'),
    ['Accept', IMAGE_ACCEPT], ['Sec-Fetch-Mode', 'no-cors'], ['Sec-Fetch-Dest', 'image'], ...referrer,
  ];
}

module.exports = { chromeBrands, requestHeaders, iconRequestHeaders, tableOrder };
