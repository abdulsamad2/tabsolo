'use strict';

/**
 * The team's own scraper portal (optional). It adds to an Automatiq order what Automatiq does not say:
 * the Ticketmaster page of the event, issue flags, and the accounts that bought tickets to it.
 * Route: GET <portal>/api/extension/orders?ids=…, with the portal's EXTENSION_API_KEY as x-api-key.
 */

const ON_THIS_COMPUTER = ['localhost', '127.0.0.1'];

/**
 * The portal's address as typed in Settings, or null. Typed without http(s)://, it gets https, or
 * plain http for this computer and for an IP address: a server reached by number rarely has a certificate.
 */
function portalBase(text) {
  const typed = String(text ?? '').trim();
  const byNumber = /^(localhost|\d{1,3}(\.\d{1,3}){3})([:/]|$)/i.test(typed);
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : `${byNumber ? 'http' : 'https'}://${typed}`);
    return url.hostname.includes('.') || ON_THIS_COMPUTER.includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}

/** True for an address that carries the key and the customer details unencrypted across a network. */
function portalInClear(base) {
  const url = URL.parse(String(base ?? ''));
  return url?.protocol === 'http:' && !ON_THIS_COMPUTER.includes(url.hostname);
}

/**
 * What the portal knows about these Automatiq order ids: { orders: { [id]: {...} } } or { error }.
 * Asked for one id, the portal also lists the accounts holding tickets to that event.
 */
async function fetchPortalOrders(fetchImpl, settings, ids, timeout = 4000) {
  const base = portalBase(settings?.url);
  const wanted = [...new Set(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100);
  if (!base || !settings?.key) return { error: 'Add the portal address and key in Settings first.', needsSetup: true };
  if (wanted.length === 0) return { orders: {} };
  let response;
  try {
    response = await fetchImpl(`${base}/api/extension/orders?ids=${wanted.join(',')}`, {
      headers: { 'x-api-key': settings.key, Accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    return { error: `Couldn't reach the portal: ${String(error?.message ?? error).split('\n')[0]}` };
  }
  // A portal from before this route existed answers 401 as well: its sign-in guard stops the request.
  if (response.status === 401) return { error: 'The portal rejected the key. Check it in Settings, and that the portal is up to date: an older one has no order route and answers the same way.' };
  let data = null;
  try { data = await response.json(); } catch {}
  if (!response.ok || !Array.isArray(data?.orders)) {
    return { error: `The portal returned HTTP ${response.status}${typeof data?.error === 'string' ? `: ${data.error.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 160)}` : ''}.` };
  }
  return { orders: Object.fromEntries(data.orders.map((order) => [order.sync_id, order])) };
}

/** Folds the portal's record into the Automatiq order, never replacing what Automatiq itself said. */
function addPortalFacts(order, known) {
  if (!known) return order;
  const fill = (key, value) => { if (value !== undefined && value !== null && value !== '' && (order[key] === undefined || order[key] === null || order[key] === '')) order[key] = value; };
  // Only a real web address: this is opened in a tab.
  if (/^https:\/\//i.test(known.ticketmasterUrl ?? '')) fill('event_url', known.ticketmasterUrl);
  for (const key of ['customer_name', 'customer_email', 'customer_phone', 'transfer_to_email', 'low_seat', 'high_seat', 'public_notes', 'last_seen_internal_notes']) fill(key, known[key]);
  fill('in_hand', known.in_hand_date);
  fill('last_seen_inventory_tags', known.inventory_tags);
  if (known.hasIssue) order.issue_note = known.issueNote || 'Flagged in the portal';
  if (Array.isArray(known.accounts)) order.accounts = known.accounts;
  return order;
}

module.exports = { portalBase, portalInClear, fetchPortalOrders, addPortalFacts };
