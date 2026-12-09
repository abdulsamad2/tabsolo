'use strict';

// Colours the standard-sale seats on a Ticketmaster seat map by price, once the map is zoomed in far
// enough to draw seats: sections keep the page's own colours, and so do resale seats, which the page
// already marks apart. Ticketmaster's own seat details call fan and broker resale the same ("Verified
// Resale Ticket"): a Fan or Broker badge is added beside that line. The page's availability data
// (the "facets" response, read in main.js) says which seats each offer covers, whether the offer is
// resale and what it costs; standard prices are also read from the page's state. The seats are
// <circle data-component="svg__seat" data-id="…">. Ticketmaster changes its pages: expect
// maintenance when those names stop matching.

/** Cheapest first: the scale every price's colour is mixed from. Deep, saturated stops: the pale yellow
 * and light green of the usual green-to-red ramp vanish among Ticketmaster's grey seats. */
const BAND_COLORS = ['#0b6b34', '#22a447', '#e0a000', '#ee6a12', '#c01c1c'];

/** "GEYDU[A,Q[M,Q]]" → GEYDUA, GEYDUQM, GEYDUQQ: seat ids are sent as a tree of shared prefixes. */
function expandPlaces(text) {
  const out = [];
  let at = 0;
  const list = (prefix) => {
    for (;;) {
      let end = at;
      while (end < text.length && !'[],'.includes(text[end])) end++;
      const id = prefix + text.slice(at, end);
      at = end;
      if (text[at] === '[') { at++; list(id); at++; } else if (id) out.push(id);
      if (text[at] !== ',') return;
      at++;
    }
  };
  list('');
  return out;
}

// ---- Fan or broker resale ----
// Ticketmaster does not say who sells a resale listing. These are the rules our scraper tags listings
// by (playwright/helpers/resaleClassifier.js), kept the same here so the map agrees with the tags on
// our orders, and like the scraper every listing gets an answer. Measured on 9,233 real listings from
// 7 events (Oct-Dec 2026): the price rule is the strong one but only about one event in five has it;
// the listing-number rule that covers the rest was right for 81% of listings (97% of the ones it called
// broker, 78% of the ones it called fan).

/** The listing number in a resale offer id, which is base32 for "3|<listing>|<hash>"; null for any other offer (standard is "2|…"). */
function listingIdOf(offerId) {
  let bits = 0;
  let value = 0;
  let text = '';
  for (const char of String(offerId ?? '').toUpperCase()) {
    const at = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
    if (at < 0) continue;
    value = ((value << 5) | at) & 0xfff;
    bits += 5;
    if (bits >= 8) { text += String.fromCharCode((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const [type, listing] = text.split('|');
  return type === '3' && /^\d+$/.test(listing ?? '') ? Number(listing) : null;
}

/** How each offer's listPrice is written in the raw facets text: true for a bare integer ("166"), false with decimals ("222.00"). JSON.parse loses this. */
function intPrices(rawText) {
  const out = new Map();
  // Each embedded offer opens with its offerId; its own fields follow before the next one.
  for (const chunk of String(rawText ?? '').split(/"offerId"\s*:\s*/).slice(1)) {
    const id = /^"([^"]+)"/.exec(chunk)?.[1];
    const price = /"listPrice"\s*:\s*(-?[0-9]+(?:\.[0-9]+)?)/.exec(chunk)?.[1];
    if (id && price !== undefined) out.set(id, !price.includes('.'));
  }
  return out;
}

/**
 * Fan or broker for every resale offer seen on a page (`offers`: id -> { int }): Map id -> 'fan' | 'broker'.
 * Where some resale prices are written as bare integers and some with decimals (some sports events), an
 * integer is a broker. All integers means the price says nothing here: all fan, the mistake that costs less.
 * With no integers (concerts, and most games), listing numbers decide: three or more within 100 of each
 * other were uploaded in bulk, by a broker. Anything else, an offer with no listing number included, is a fan's.
 */
function resaleKinds(offers) {
  const ids = [...offers.keys()];
  const ints = ids.filter((id) => offers.get(id).int === true).length;
  const decimals = ids.filter((id) => offers.get(id).int === false).length;
  if (ints > 0) return new Map(ids.map((id) => [id, decimals > 0 && offers.get(id).int === true ? 'broker' : 'fan']));
  const kinds = new Map(ids.map((id) => [id, 'fan']));
  let cluster = [];
  const close = () => { if (cluster.length >= 3) for (const offer of cluster) kinds.set(offer.id, 'broker'); };
  for (const offer of ids.map((id) => ({ id, listing: listingIdOf(id) })).filter((o) => o.listing !== null).sort((a, b) => a.listing - b.listing)) {
    if (cluster.length && offer.listing - cluster.at(-1).listing > 100) { close(); cluster = []; }
    cluster.push(offer);
  }
  close();
  return kinds;
}

/**
 * A tab's prices: the seats to colour by id (standard sale), the resale seats by id ({ offer, price }),
 * which keep the page's colour, and every resale offer seen on the page ({ int }: how its price was written).
 */
const newPrices = () => ({ seats: new Map(), resale: new Map(), offers: new Map() });

/** Adds one facets response to `prices`. `rawText` is the response as sent: only it says how each price was written. */
function addFacets(prices, body, rawText = '') {
  const offers = new Map((body?._embedded?.offer ?? []).map((offer) => [offer.offerId, offer]));
  const ints = intPrices(rawText);
  for (const facet of body?.facets ?? []) {
    if (!facet.available) continue;
    const ids = facet.offers ?? [];
    const resale = (facet.inventoryTypes ?? ids.map((id) => offers.get(id)?.inventoryType)).some((type) => /resale/i.test(type ?? ''));
    const [cheapest] = ids.map((id) => ({ id, price: Number(offers.get(id)?.totalPrice ?? offers.get(id)?.listPrice) })).filter((offer) => offer.price > 0).sort((a, b) => a.price - b.price);
    if (resale) for (const id of ids) prices.offers.set(id, { int: ints.get(id) ?? prices.offers.get(id)?.int });
    for (const id of (facet.places ?? []).flatMap(expandPlaces)) {
      if (resale) { prices.resale.set(id, { offer: cheapest?.id ?? ids[0], price: cheapest?.price ?? null }); prices.seats.delete(id); }
      else if (cheapest && !prices.resale.has(id)) prices.seats.set(id, cheapest.price);
    }
  }
  return prices;
}

/*
 * Runs in the page's main world. Standard-sale prices arrive in a binary format, so they are read from
 * where the page keeps them once decoded: a React state object { places: [{ placeId, isAvailable,
 * offers: [{ prices: [{ displayPrice (cents) }] }] }], sections: [{ name, offers }] }. Only reads; leaves
 * nothing behind. Returns { seats: { id: dollars }, sections: { section name: cheapest dollars } } or null.
 */
function pageReadStandardPrices() {
  const fiberOf = (el) => el && el[Object.keys(el).find((key) => key.startsWith('__reactFiber'))];
  const stateIn = (fiber) => {
    for (let hook = fiber.memoizedState, i = 0; hook && typeof hook === 'object' && i < 40; hook = hook.next, i++) {
      const value = hook.memoizedState;
      if (value && Array.isArray(value.places) && Array.isArray(value.sections)) return value;
    }
    return null;
  };
  let root = fiberOf(document.querySelector('[data-component="svg__section"]'));
  if (!root) return null;
  while (root.return) root = root.return;
  let state = null;
  const stack = [root];
  for (let seen = 0; stack.length && !state && seen < 100000; seen++) {
    const fiber = stack.pop();
    if (typeof fiber.type === 'function') state = stateIn(fiber);
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  if (!state) return null;
  const cheapest = (offers) => {
    const all = (offers || []).flatMap((offer) => (offer.prices || []).map((price) => price.displayPrice / 100)).filter((n) => n > 0);
    return all.length ? Math.min(...all) : null;
  };
  const out = { seats: {}, sections: {} };
  for (const place of state.places) {
    const price = place.isAvailable ? cheapest(place.offers) : null;
    if (price) out.seats[place.placeId] = price;
  }
  for (const section of state.sections) {
    const price = cheapest(section.offers);
    if (price) out.sections[section.name] = price;
  }
  return out;
}
const STANDARD_PRICE_READER = `(${pageReadStandardPrices.toString()})()`;

/** Adds the seat prices STANDARD_PRICE_READER returned to `prices` (resale seats stay uncoloured). */
function addStandard(prices, read) {
  for (const [id, price] of Object.entries(read?.seats ?? {})) if (!prices.resale.has(id)) prices.seats.set(id, price);
  return prices;
}

/** One colour per different price, cheapest green through yellow to dearest red: [{ from, to, color }]. */
function priceBands(values) {
  const unique = [...new Set(values)].sort((a, b) => a - b);
  const stops = BAND_COLORS.map((hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)));
  return unique.map((price, i) => {
    const at = unique.length === 1 ? 0 : i * (stops.length - 1) / (unique.length - 1);
    const low = Math.min(Math.floor(at), stops.length - 2);
    const mixed = stops[low].map((channel, c) => Math.round(channel + (stops[low + 1][c] - channel) * (at - low)));
    // shortcut: past a few hundred different prices, neighbours can round to the same colour.
    return { from: price, to: price, color: `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}` };
  });
}

/* Runs inside the page (an isolated world); must be self-contained. */
function pagePaintSeats(data) {
  const first = !globalThis.__tsSeatPrices;
  globalThis.__tsSeatPrices = data;
  // One colour per price, looked up at once: walking the price list for each of thousands of seats
  // on every pass kept big maps busy.
  let colorsFor = null;
  let colors = new Map();
  const colorOf = (price) => {
    const data = globalThis.__tsSeatPrices;
    if (colorsFor !== data) { colorsFor = data; colors = new Map(data.bands.map((band) => [band.to, band.color])); }
    return price === undefined ? undefined : colors.get(price) ?? data.bands.find((band) => price <= band.to)?.color;
  };
  // Ticketmaster renames things now and then, so a seat is any seat-like element carrying a seat id.
  const SEAT = '[data-component="svg__seat"], [data-component*="seat" i]:not([data-component*="section" i]), circle[data-id]';
  const idOf = (el) => el.dataset.id || el.dataset.seatId || el.dataset.placeId || el.id;
  // Only seats the page itself shows as available: a sold seat keeps Ticketmaster's grey and gets no tag.
  const availableSeat = (el) => el.dataset.statuses === undefined || /available/i.test(el.dataset.statuses) && !/unavailable/i.test(el.dataset.statuses);
  const money = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
  const paintSeat = (el) => {
    const color = availableSeat(el) ? colorOf(globalThis.__tsSeatPrices.seats[idOf(el)]) : undefined;
    if (el.dataset.tsPrice === (color ?? '')) return color;
    el.dataset.tsPrice = color ?? '';
    if (color) {
      el.style.setProperty('fill', color, 'important');
      el.style.setProperty('fill-opacity', '1', 'important'); // the page fades some seats; a priced seat shows its full colour
      el.style.setProperty('stroke', '#111', 'important');
    } else { el.style.removeProperty('fill'); el.style.removeProperty('fill-opacity'); el.style.removeProperty('stroke'); }
    return color;
  };
  // The whole map, or only what just appeared or changed (`roots`): a change repaints only itself.
  const paint = (roots) => {
    const each = (selector, fn) => {
      if (!roots) { document.querySelectorAll(selector).forEach(fn); return; }
      for (const root of roots) {
        if (root.matches(selector)) fn(root);
        root.querySelectorAll(selector).forEach(fn);
      }
    };
    let painted = 0;
    let onMap = 0;
    each(SEAT, (el) => { onMap++; if (paintSeat(el)) painted++; });
    // What the legend reports, so a map that stopped matching shows at once instead of looking unpriced.
    if (!roots) globalThis.__tsSeatCount = { painted, onMap, priced: Object.keys(globalThis.__tsSeatPrices.seats).length };
  };
  // The price key sits folded in the corner, out of the map's way, and opens with a click to say which
  // colour is which price.
  const legend = () => {
    let box = document.getElementById('__ts-seat-prices');
    if (!box) {
      box = document.createElement('div');
      box.id = '__ts-seat-prices';
      box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;font:500 12px/1.5 -apple-system,system-ui,sans-serif;padding:8px 12px;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.35)';
      document.body.append(box);
    }
    // Redrawn only when what it says changes: the redraw is itself a page change, and page changes
    // call this again, so redrawing every time kept the page busy forever.
    const open = globalThis.__tsSeatLegendOpen === true;
    const key = JSON.stringify([globalThis.__tsSeatPrices.bands, globalThis.__tsSeatPrices.resaleNote, globalThis.__tsSeatCount, open]);
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    const title = Object.assign(document.createElement('button'), { type: 'button', textContent: open ? 'Seat prices ✕' : 'Seat prices ▸' });
    title.setAttribute('aria-expanded', String(open));
    title.style.cssText = 'all:unset;display:block;cursor:pointer;font-weight:700;margin-bottom:2px';
    title.onclick = () => { globalThis.__tsSeatLegendOpen = !open; legend(); };
    if (!open) { box.replaceChildren(title); return; }
    // Every price has its own colour; the legend names at most ten of them, cheapest to dearest.
    const all = globalThis.__tsSeatPrices.bands;
    const shown = all.length <= 10 ? all : Array.from({ length: 10 }, (_, i) => all[Math.round(i * (all.length - 1) / 9)]);
    const count = globalThis.__tsSeatCount ?? { painted: 0, onMap: 0, priced: 0 };
    const status = Object.assign(document.createElement('div'), {
      textContent: count.onMap === 0 ? `${count.priced} seat prices read; zoom in to see the seats`
        : `${count.painted} of ${count.onMap} seats on screen coloured`,
    });
    status.id = '__ts-seat-count';
    status.style.cssText = 'margin-top:4px;opacity:.7;font-size:11px';
    const resale = Object.assign(document.createElement('div'), { textContent: globalThis.__tsSeatPrices.resaleNote });
    resale.style.cssText = status.style.cssText;
    box.replaceChildren(title, ...shown.map((band) => {
      const row = document.createElement('div');
      const dot = document.createElement('span');
      dot.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;background:${band.color}`;
      row.append(dot, band.from === band.to ? money(band.from) : `${money(band.from)} – ${money(band.to)}`);
      return row;
    }), status, resale);
  };
  paint();
  legend();
  if (!first) return;
  // Seats are drawn as the map is zoomed and moved: what appears (or changes its status) is painted, and
  // the legend's count, which needs every seat, is taken again at most every 2 s.
  let changed = new Set();
  let queued = false;
  let recount = null;
  const ours = (node) => node.hasAttribute('data-fleet-ring') || node.closest('[id^="__ts-seat"]');
  // Fan or broker, for the resale seat under the pointer. It goes into the page's own seat details as a
  // badge beside "Verified Resale Ticket". Until those open (and when they can't be found: another
  // language, a changed page) a small tag says it beside the seat, where the details never open.
  const KINDS = { fan: ['Fan', '#15803d'], broker: ['Broker', '#6d28d9'] };
  let tip = null;
  let hover = null; // { seat, kind }: the fan or broker resale seat under the pointer
  /**
   * The line of the page's seat details naming the ticket type: text saying "resale" inside a box of
   * a card's size that opens right above or below the seat. The listings beside the map say
   * "Verified Resale Ticket" too, but no box of theirs sits over the seat.
   */
  const detailsLine = (seat) => {
    const at = seat.getBoundingClientRect();
    const x = at.left + at.width / 2;
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (!/resale/i.test(node.nodeValue) || node.parentElement.closest('[id^="__ts-seat"]')) continue;
      for (let el = node.parentElement; el && !el.contains(seat); el = el.parentElement) {
        const box = el.getBoundingClientRect();
        const gap = Math.min(Math.abs(box.top - at.bottom), Math.abs(at.top - box.bottom));
        if (box.width >= 120 && box.width <= 600 && box.height >= 60 && box.height <= 700 && box.left <= x && x <= box.right && gap <= 40) return node.parentElement;
      }
    }
    return null;
  };
  const badgeDetails = () => {
    // A badge in place is this seat's: moving to another seat takes it away.
    if (!hover || document.getElementById('__ts-seat-kind')) return;
    const line = detailsLine(hover.seat);
    if (!line) return;
    const [label, color] = KINDS[hover.kind];
    const badge = Object.assign(document.createElement('span'), { id: '__ts-seat-kind', textContent: label, title: 'TabSolo: our best guess at who is selling' });
    badge.style.cssText = `display:inline-block;margin-left:8px;padding:1px 9px;border-radius:999px;vertical-align:middle;white-space:nowrap;background:${color};color:#fff;font:700 12px/1.6 -apple-system,system-ui,sans-serif;letter-spacing:.02em`;
    line.append(badge);
    if (tip) tip.style.display = 'none';
  };
  // One listener for the whole map: nothing is added to the seats themselves.
  document.addEventListener('mouseover', (event) => {
    const seat = event.target.closest?.(SEAT);
    const known = seat && availableSeat(seat) ? globalThis.__tsSeatPrices.resale[idOf(seat)] : null;
    const kind = known && KINDS[known[0]] ? known[0] : null;
    if (kind && hover?.seat === seat) return;
    hover = kind ? { seat, kind } : null;
    // The page reuses its details from seat to seat: the last seat's badge must not stay on them.
    document.getElementById('__ts-seat-kind')?.remove();
    if (tip) tip.style.display = 'none';
    if (!hover) return;
    if (!tip) {
      tip = document.createElement('div');
      tip.id = '__ts-seat-tip';
      tip.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#111;color:#fff;font:600 11px/1.4 -apple-system,system-ui,sans-serif;padding:3px 8px;border-radius:6px;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.35)';
      document.body.append(tip);
    }
    tip.textContent = [`Resale · ${KINDS[kind][0]}`, known[1] && money(known[1])].filter(Boolean).join(' · ');
    tip.style.display = 'block';
    // Level with the seat, to its right (left at the window's edge): the details open above or below it.
    const at = seat.getBoundingClientRect();
    tip.style.left = `${at.right + 10 + tip.offsetWidth > innerWidth ? at.left - 10 - tip.offsetWidth : at.right + 10}px`;
    tip.style.top = `${at.top + at.height / 2 - tip.offsetHeight / 2}px`;
    // The details open a moment after the pointer arrives, and may only change their text: look a few times.
    for (const wait of [0, 150, 350, 700, 1200]) setTimeout(() => { if (hover?.seat === seat) badgeDetails(); }, wait);
  }, true);
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') changed.add(record.target);
      else for (const node of record.addedNodes) if (node.nodeType === 1 && !ours(node)) changed.add(node);
    }
    if (!changed.size || queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      const roots = [...changed].filter((node) => node.isConnected);
      changed = new Set();
      paint(roots);
      badgeDetails(); // the page's seat details may be what just appeared
      recount ??= setTimeout(() => { recount = null; paint(); legend(); }, 2000);
    }, 150);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-statuses'] });
}

/** `prices` as built by addFacets and addStandard. Returns the script to run in the page, or null with nothing to show. */
function buildSeatPriceScript(prices) {
  if (prices.seats.size === 0 && prices.resale.size === 0) return null;
  const kinds = resaleKinds(prices.offers);
  // Each resale seat as [fan | broker | resale (not told apart), price].
  const resale = [...prices.resale].map(([id, { offer, price }]) => [id, [kinds.get(offer) ?? 'resale', price]]);
  const count = (kind) => resale.filter(([, [is]]) => is === kind).length;
  const data = {
    seats: Object.fromEntries(prices.seats),
    resale: Object.fromEntries(resale),
    resaleNote: resale.length ? `Resale seats: ${count('fan')} fan · ${count('broker')} broker${count('resale') ? ` · ${count('resale')} other` : ''}` : '',
    bands: priceBands([...prices.seats.values()]),
  };
  return `(${pagePaintSeats.toString()})(${JSON.stringify(data)})`;
}

module.exports = { newPrices, expandPlaces, listingIdOf, resaleKinds, addFacets, addStandard, STANDARD_PRICE_READER, priceBands, buildSeatPriceScript };
