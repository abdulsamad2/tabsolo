'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ordersURL, fetchOrders, fetchOrderDetail, confirmOrder, eventSearchURL, eventSearchNote } = require('../src/sync');
const { portalBase, portalInClear, fetchPortalOrders, addPortalFacts } = require('../src/portal');

test('builds the Get Orders URL from UI filters', () => {
  const url = ordersURL({ page: 3, limit: 500, status: 'delivered,bogus', marketplace: 'viagogo', search: 'Lakers', dateFrom: '2026-01-01', dateTo: 'nope', orderBy: 'occurs_at', direction: 'asc' });
  assert.equal(url.origin + url.pathname, 'https://app.seatscouts.com/sync/api/orders');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    limit: '100', page: '3', status: 'delivered', marketplace: 'viagogo', event_name: 'Lakers',
    order_date_from: '2026-01-01', order_by: 'occurs_at', order_by_direction: 'asc',
  });
  assert.equal(ordersURL({ search: '123456789' }).searchParams.get('order_id'), '123456789', 'a number searches order #');
  assert.equal(ordersURL({}).searchParams.get('limit'), '50');
});

test('fetches orders with Sync headers and reports failures without leaking the token', async () => {
  let seen;
  const ok = async (url, options) => {
    seen = { url, headers: options.headers };
    return { ok: true, status: 200, text: async () => JSON.stringify({ count: 2230, page: 1, data: [{ id: 1, order_id: '555' }] }) };
  };
  const result = await fetchOrders(ok, { companyId: '42', apiToken: 'tok' }, { limit: 1 });
  assert.deepEqual(result, { count: 2230, page: 1, limit: 1, orders: [{ id: 1, order_id: '555' }] });
  assert.equal(seen.headers['X-Company-Id'], '42');
  assert.equal(seen.headers['X-Api-Token'], 'tok');

  const denied = async () => ({ ok: false, status: 401, text: async () => '{"error":"bad token tok"}' });
  const failure = await fetchOrders(denied, { companyId: '42', apiToken: 'tok' });
  assert.match(failure.error, /rejected the Company ID or API token/);
  assert.ok(!failure.error.includes('tok"'));

  assert.equal((await fetchOrders(ok, null)).needsSetup, true);
  const offline = async () => { throw new Error('getaddrinfo ENOTFOUND\nstack'); };
  assert.equal((await fetchOrders(offline, { companyId: '1', apiToken: 't' })).error, "Couldn't reach Automatiq: getaddrinfo ENOTFOUND");
});

test('event search goes to Ticketmaster with the event date', () => {
  const event = {
    eventName: 'Lakers vs Celtics', venueName: 'Crypto.com Arena', city: 'Los Angeles', occursAt: '2026-12-01T19:30:00',
    section: '112', row: 'F', quantity: 2, orderId: '700000001', marketplace: 'viagogo',
  };
  assert.equal(eventSearchURL(event), 'https://www.ticketmaster.com/search?q=Lakers+vs+Celtics');
  assert.equal(eventSearchURL({ eventName: 'Bad Bunny' }), 'https://www.ticketmaster.com/search?q=Bad+Bunny');
  assert.equal(eventSearchURL({ eventName: '  ' }), null);
  assert.equal(eventSearchNote(event), 'Lakers vs Celtics\nVenue: Crypto.com Arena, Los Angeles\nDate: 2026-12-01 7:30 PM\nSec 112 · Row F · Qty 2\nOrder #700000001 (viagogo)');
  assert.equal(ordersURL({ status: 'invoiced' }).searchParams.get('status'), 'invoiced');
});

test('one order comes back with its customer, and seats and recipient from its transfers', async () => {
  const asked = [];
  const reply = (data, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
  const api = async (url, options) => {
    asked.push([new URL(url).pathname + new URL(url).search, options.headers['X-Company-Id'], options.headers['X-Api-Token']]);
    if (url.includes('/transfers')) return reply({ transfers: [{ email: 'buyer@example.com', first_name: 'Bo', last_name: 'Lee', tickets: [{ seat: 6 }, { seat: 5 }] }, { email: 'buyer@example.com', tickets: [{ seat: 7 }] }] });
    return reply({ id: 9001, order_id: '700000001', status: 'confirmed', low_seat: null, customer: { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@example.com', phone: '555-0100' } });
  };
  const { order } = await fetchOrderDetail(api, { companyId: '42', apiToken: 'tok' }, 9001);
  assert.deepEqual(asked, [['/sync/api/orders/9001', '42', 'tok'], ['/sync/api/transfers?order_id=9001', '42', 'tok']]);
  assert.deepEqual(order, {
    id: 9001, order_id: '700000001', status: 'confirmed', customer_name: 'Ana Ruiz', customer_email: 'ana@example.com', customer_phone: '555-0100',
    transfer_to_email: 'buyer@example.com', transfer_to_name: 'Bo Lee', low_seat: 5, high_seat: 7, seats: '5, 6, 7',
  });

  // No transfers yet (a new sale): the order still shows, with the seats Automatiq gave.
  const noTransfers = async (url) => (url.includes('/transfers') ? reply({}, 500) : reply({ id: 1, low_seat: '3', high_seat: '4' }));
  assert.deepEqual((await fetchOrderDetail(noTransfers, { companyId: '42', apiToken: 'tok' }, 1)).order, {
    id: 1, low_seat: '3', high_seat: '4', customer_name: undefined, customer_email: undefined, customer_phone: undefined, transfer_to_email: undefined, transfer_to_name: undefined,
  });
  const denied = await fetchOrderDetail(async () => reply({ error: 'bad key s3kret9' }, 401), { companyId: '42', apiToken: 's3kret9' }, 1);
  assert.match(denied.error, /rejected the Company ID or API token/);
  assert.ok(!denied.error.includes('s3kret9'), 'the token is not echoed');
  assert.equal((await fetchOrderDetail(api, null, 1)).needsSetup, true);
  assert.match((await fetchOrderDetail(api, { companyId: '42', apiToken: 'tok' }, '1/../x')).error, /no Automatiq id/);
});

test('confirming an order is one PATCH to that order, and a refusal is reported', async () => {
  let seen;
  const accept = async (url, options) => { seen = [url, options.method, options.headers['X-Company-Id'], options.headers['X-Api-Token']]; return { ok: true, status: 200, text: async () => '{}' }; };
  assert.deepEqual(await confirmOrder(accept, { companyId: '42', apiToken: 's3kret9' }, 9001), { ok: true });
  assert.deepEqual(seen, ['https://app.seatscouts.com/sync/api/orders/9001/confirm', 'PATCH', '42', 's3kret9']);
  const refuse = async () => ({ ok: false, status: 422, text: async () => '{"error":"Order is already confirmed"}' });
  assert.deepEqual(await confirmOrder(refuse, { companyId: '42', apiToken: 's3kret9' }, 9001), { error: 'Automatiq returned HTTP 422: Order is already confirmed.' });
  assert.equal((await confirmOrder(accept, null, 9001)).needsSetup, true);
  assert.match((await confirmOrder(accept, { companyId: '42', apiToken: 's3kret9' }, '9001/reject')).error, /no Automatiq id/);
});

test('the portal is asked once for a page of orders, with its key', async () => {
  assert.equal(portalBase(' https://portal.example.com/dashboard/orders '), 'https://portal.example.com');
  assert.equal(portalBase('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
  // Typed without a scheme: https for a name, http for this computer or a server reached by number.
  assert.equal(portalBase('portal.example.com/login'), 'https://portal.example.com');
  assert.equal(portalBase('203.0.113.5:3000'), 'http://203.0.113.5:3000');
  assert.equal(portalBase('localhost:3000'), 'http://localhost:3000');
  // Plain http to another machine is allowed, and flagged so Settings can say so.
  assert.equal(portalBase('http://portal.example.com'), 'http://portal.example.com');
  assert.deepEqual(['http://portal.example.com', 'http://203.0.113.5:3000', 'https://portal.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000', ''].map(portalInClear),
    [true, true, false, false, false, false]);
  assert.equal(portalBase('ftp://portal.example.com'), null);
  assert.equal(portalBase('portal'), null);

  let seen;
  const portal = async (url, options) => {
    seen = [url, options.headers['x-api-key']];
    return { ok: true, status: 200, json: async () => ({ ok: true, orders: [{ sync_id: 9001, ticketmasterUrl: 'https://www.ticketmaster.com/event/ABC', hasIssue: true, issueNote: '', customer_email: 'portal@example.com', accounts: [{ email: 'acct@example.com', tickets: 4 }] }] }) };
  };
  const found = await fetchPortalOrders(portal, { url: 'https://portal.example.com', key: 'k1' }, [9001, '9002', 9001, 'x', -4]);
  assert.deepEqual(seen, ['https://portal.example.com/api/extension/orders?ids=9001,9002', 'k1']);
  assert.deepEqual(Object.keys(found.orders), ['9001']);

  // Automatiq's own values win; the portal fills the gaps and adds the event page, the flag and the accounts.
  const order = addPortalFacts({ id: 9001, customer_email: 'sync@example.com', low_seat: null }, found.orders[9001]);
  assert.deepEqual(order, {
    id: 9001, customer_email: 'sync@example.com', low_seat: null, event_url: 'https://www.ticketmaster.com/event/ABC',
    issue_note: 'Flagged in the portal', accounts: [{ email: 'acct@example.com', tickets: 4 }],
  });
  assert.equal(addPortalFacts({ id: 1 }, { ticketmasterUrl: 'javascript:alert(1)' }).event_url, undefined, 'only a web address is opened');

  assert.equal((await fetchPortalOrders(portal, { url: '', key: 'k1' }, [1])).needsSetup, true);
  assert.match((await fetchPortalOrders(async () => ({ ok: false, status: 401, json: async () => ({}) }), { url: 'https://p.example.com', key: 'k' }, [1])).error, /rejected the key/);
  assert.match((await fetchPortalOrders(async () => { throw new Error('offline'); }, { url: 'https://p.example.com', key: 'k' }, [1])).error, /Couldn't reach the portal: offline/);
});
