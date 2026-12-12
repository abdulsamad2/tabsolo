'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromeBrands, requestHeaders, iconRequestHeaders, tableOrder } = require('../src/chrome-requests');

const header = (list) => list.map(([brand, version]) => `"${brand}";v="${version}"`).join(', ');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const ID = {
  userAgent: UA,
  hints: new Map([['sec-ch-ua', header(chromeBrands('156.0.8078.129').brands)], ['sec-ch-ua-mobile', '?0'], ['sec-ch-ua-platform', '"macOS"']]),
  fullVersionList: header(chromeBrands('156.0.8078.129').fullVersionList),
  acceptLanguage: 'en-US,en;q=0.9',
};
// Headers as Electron hands them over, written "Name" or "Name: value"; the debugger's override is on.
const given = (line) => Object.fromEntries(line.split(' | ').map((part) => {
  const [name, value] = part.split(': ');
  return [name, value ?? { 'User-Agent': 'Mozilla/5.0 TabSolo/1.0 Electron/45', 'Accept-Language': 'en-US,en;q=0.9' }[name] ?? 'x'];
}));
const sent = (line, url = 'https://site.example/', redirected = false) => Object.keys(requestHeaders(given(line), url, ID, redirected)).join(' | ').toLowerCase();

test('the brand list is Chrome\'s for each version: Chrome 158, this Electron\'s 156 and Jancy\'s 150 as measured', () => {
  assert.equal(header(chromeBrands('158.0.7922.74').brands), '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"');
  assert.equal(header(chromeBrands('156.0.8078.129').brands), '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"');
  assert.equal(header(chromeBrands('150.0.0.0').brands), '"Not;A=Brand";v="8", "Chromium";v="150", "Google Chrome";v="150"');
  assert.equal(header(chromeBrands('156.0.8078.129').fullVersionList), '"Not:A-Brand";v="8.0.0.0", "Chromium";v="156.0.8078.129", "Google Chrome";v="156.0.8078.129"');
});

// Each expected line is what Chrome 158 sent for the same request (HTTP/2, 2026-12-12).
test('a navigation leads with the three client hints and ends with Accept-Language', () => {
  assert.equal(
    sent('Upgrade-Insecure-Requests | User-Agent | Accept-Language | Accept | Sec-Fetch-Site | Sec-Fetch-Mode: navigate | Sec-Fetch-User | Sec-Fetch-Dest: document | Accept-Encoding'),
    'sec-ch-ua | sec-ch-ua-mobile | sec-ch-ua-platform | upgrade-insecure-requests | user-agent | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-user | sec-fetch-dest | accept-encoding | accept-language',
  );
  // Chrome sends no client hints over plain http.
  assert.equal(sent('Upgrade-Insecure-Requests | User-Agent | Accept | Sec-Fetch-Mode: navigate | Accept-Encoding | Accept-Language', 'http://site.example/'),
    'upgrade-insecure-requests | user-agent | accept | sec-fetch-mode | accept-encoding | accept-language');
});

test('a page\'s own request keeps Chromium\'s order, with Accept-Language after Accept-Encoding and before the cookie', () => {
  assert.equal(
    sent('sec-ch-ua-platform | User-Agent | sec-ch-ua | Content-Type | sec-ch-ua-mobile | Accept-Language | Accept | Origin | Sec-Fetch-Site | Sec-Fetch-Mode: cors | Sec-Fetch-Dest: empty | Referer | Accept-Encoding | Cookie'),
    'sec-ch-ua-platform | user-agent | sec-ch-ua | content-type | sec-ch-ua-mobile | accept | origin | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
  const out = requestHeaders(given('sec-ch-ua-platform | User-Agent | sec-ch-ua: "Chromium";v="156" | Accept-Language: de | Accept | Accept-Encoding'), 'https://site.example/api', ID);
  assert.equal(out['User-Agent'], UA);
  assert.equal(out['sec-ch-ua'], '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"');
  assert.deepEqual(Object.keys(out), ['sec-ch-ua-platform', 'User-Agent', 'sec-ch-ua', 'Accept-Language', 'Accept', 'Accept-Encoding'], 'a language the page set itself stays in place');
});

test('a worker\'s script and its requests carry no client hints, and the script\'s User-Agent comes after the referrer', () => {
  assert.equal(
    sent('Accept | User-Agent | Accept-Language | Sec-Fetch-Site | Sec-Fetch-Mode: same-origin | Sec-Fetch-Dest: worker | Referer | Accept-Encoding | Cookie'),
    'accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | user-agent | accept-encoding | accept-language | cookie',
  );
  assert.equal(
    sent('User-Agent | Accept-Language | Accept | Sec-Fetch-Site | Sec-Fetch-Mode: cors | Sec-Fetch-Dest: empty | Referer | Accept-Encoding'),
    'user-agent | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language',
  );
});

test('the site-icon request goes out as Chrome\'s image request for the page', () => {
  const icon = iconRequestHeaders('https://site.example/favicon.ico', 'https://site.example/events?id=1#seats', ID);
  assert.deepEqual(icon.map(([name]) => name), ['sec-ch-ua-platform', 'User-Agent', 'sec-ch-ua', 'sec-ch-ua-mobile', 'Accept', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest', 'Referer']);
  assert.equal(new Map(icon).get('Referer'), 'https://site.example/events?id=1');
  // Electron puts the named mode and destination ahead of Sec-Fetch-Site: the header hook puts them back.
  assert.equal(
    sent('sec-ch-ua-platform | User-Agent | sec-ch-ua | sec-ch-ua-mobile | Accept | Sec-Fetch-Mode: no-cors | Sec-Fetch-Dest: image | Sec-Fetch-Site | Referer | Accept-Encoding | Accept-Language | Cookie'),
    'sec-ch-ua-platform | user-agent | sec-ch-ua | sec-ch-ua-mobile | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
  assert.equal(
    sent('sec-ch-ua-platform | User-Agent | sec-ch-ua | sec-ch-ua-mobile | Accept | Sec-Fetch-Mode: no-cors | Sec-Fetch-Dest: image | Sec-Fetch-Site: cross-site | Referer | Accept-Encoding | Accept-Language'),
    'sec-ch-ua-platform | user-agent | sec-ch-ua | sec-ch-ua-mobile | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | sec-fetch-storage-access | referer | accept-encoding | accept-language',
    'an icon on another site',
  );
  const referer = (iconURL, pageURL) => new Map(iconRequestHeaders(iconURL, pageURL, ID)).get('Referer');
  assert.equal(referer('https://cdn.example/icon.png', 'https://site.example/events?id=1'), 'https://site.example/', 'only the origin goes to another site');
  assert.equal(referer('http://cdn.example/icon.png', 'https://site.example/events'), undefined, 'nothing from https to http');
  assert.equal(referer('https://site.example/favicon.ico', 'about:blank'), undefined);
  assert.deepEqual(iconRequestHeaders('http://site.example/favicon.ico', 'http://site.example/', ID).map(([name]) => name), ['User-Agent', 'Accept', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest', 'Referer']);
});

test('after a redirect a navigation carries its client hints behind Sec-Fetch-Dest, as Chrome does', () => {
  const hop = 'Upgrade-Insecure-Requests | User-Agent | Accept-Language | Accept | Sec-Fetch-Site | Sec-Fetch-Mode: navigate | Sec-Fetch-User | Sec-Fetch-Dest: document | Referer | Accept-Encoding | Cookie';
  assert.equal(sent(hop, 'https://site.example/next', true),
    'upgrade-insecure-requests | user-agent | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-user | sec-fetch-dest | sec-ch-ua | sec-ch-ua-mobile | sec-ch-ua-platform | referer | accept-encoding | accept-language | cookie');
  // The same request asked again without a redirect (a proxy login) is still a first request.
  assert.ok(sent(hop, 'https://site.example/next').startsWith('sec-ch-ua | sec-ch-ua-mobile | sec-ch-ua-platform | upgrade-insecure-requests'));
  assert.ok(!sent(hop, 'http://site.example/next', true).includes('sec-ch-ua'), 'none over plain http');
});

test('Chrome\'s header table gives a script\'s headers the order Chrome 158 sent them in', () => {
  const engine = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'user-agent'];
  const order = (...own) => tableOrder([...own, ...engine]).join(' ');
  assert.equal(order('x-kpsdk-ct', 'x-kpsdk-h', 'x-kpsdk-v'), 'x-kpsdk-ct x-kpsdk-v sec-ch-ua-platform user-agent x-kpsdk-h sec-ch-ua sec-ch-ua-mobile');
  assert.equal(order('authorization', 'x-csrf-token', 'x-requested-with'), 'sec-ch-ua-platform authorization x-csrf-token x-requested-with user-agent sec-ch-ua sec-ch-ua-mobile');
  assert.equal(order('x-a', 'x-b'), 'sec-ch-ua-platform user-agent sec-ch-ua x-a sec-ch-ua-mobile x-b');
  // Fifteen headers, one name past 48 bytes: every branch of the hash and two growths of the table.
  assert.equal(
    order('cache-control', 'content-type', 'if-none-match', 'pragma', 'x-amz-content-sha256', 'x-an-even-longer-custom-header-name-that-passes-forty-eight-bytes', 'x-device-id', 'x-kpsdk-im', 'x-tm-region', 'x-trace-id', 'x-xsrf-token'),
    'x-amz-content-sha256 x-an-even-longer-custom-header-name-that-passes-forty-eight-bytes if-none-match sec-ch-ua-platform cache-control x-xsrf-token x-device-id pragma sec-ch-ua x-kpsdk-im sec-ch-ua-mobile x-trace-id user-agent content-type x-tm-region',
  );
});

test('three, seven or fifteen script headers are put back in Chrome\'s order, which the added Accept-Language had changed', () => {
  // Ticketmaster's bot check, as this app's engine handed it over on the sign-in page, and as Chrome sent it.
  const tail = ' | Accept: */* | Sec-Fetch-Site | Sec-Fetch-Mode: cors | Sec-Fetch-Dest: empty | Referer | Accept-Encoding | Cookie';
  assert.equal(
    sent(`x-kpsdk-ct | sec-ch-ua-platform | Accept-Language | x-kpsdk-h | sec-ch-ua | sec-ch-ua-mobile | x-kpsdk-v | User-Agent${tail}`),
    'x-kpsdk-ct | x-kpsdk-v | sec-ch-ua-platform | user-agent | x-kpsdk-h | sec-ch-ua | sec-ch-ua-mobile | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
  // Six headers: the table is the same size with or without the language, so the order already is Chrome's.
  assert.equal(
    sent(`sec-ch-ua-platform | User-Agent | sec-ch-ua | Accept-Language | x-a | sec-ch-ua-mobile | x-b${tail}`),
    'sec-ch-ua-platform | user-agent | sec-ch-ua | x-a | sec-ch-ua-mobile | x-b | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
  // An order the table does not explain is left as it came.
  assert.equal(
    sent(`x-kpsdk-v | x-kpsdk-h | Accept-Language | x-kpsdk-ct | sec-ch-ua | sec-ch-ua-mobile | sec-ch-ua-platform | User-Agent${tail}`),
    'x-kpsdk-v | x-kpsdk-h | x-kpsdk-ct | sec-ch-ua | sec-ch-ua-mobile | sec-ch-ua-platform | user-agent | accept | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
});

test('an Accept the script set itself is one of its table headers, and is put back with them', () => {
  // Fifteen headers with the script's own Accept among them; the expected line is Chrome 158's.
  assert.equal(
    sent('x-amz-content-sha256 | sec-ch-ua-platform | authorization | x-device-id | sec-ch-ua | x-kpsdk-im | sec-ch-ua-mobile | x-kpsdk-v | Accept: application/json | content-type | x-csrf-token | Accept-Language | x-nonce | x-b3-traceid | User-Agent | if-modified-since | Sec-Fetch-Site | Sec-Fetch-Mode: cors | Sec-Fetch-Dest: empty | Referer | Accept-Encoding | Cookie'),
    'x-amz-content-sha256 | sec-ch-ua-platform | authorization | x-csrf-token | x-device-id | sec-ch-ua | x-nonce | x-kpsdk-im | sec-ch-ua-mobile | x-kpsdk-v | x-b3-traceid | user-agent | accept | if-modified-since | content-type | sec-fetch-site | sec-fetch-mode | sec-fetch-dest | referer | accept-encoding | accept-language | cookie',
  );
});
