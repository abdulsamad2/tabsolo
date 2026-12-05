'use strict';

// Colours the seats on a Ticketmaster seat map by price. The page's own availability data (the
// "facets" response, read in main.js) says which seats each offer covers and what the offer costs;
// the seats are <circle data-component="svg__seat" data-id="…"> and the sections
// <path data-component="svg__section" data-section-id="…">. Ticketmaster changes its pages: expect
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

/** A tab's prices: seats by id, resale sections by shape id, standard-sale sections by name (cheapest each). */
const newPrices = () => ({ seats: new Map(), sections: new Map(), sectionNames: new Map() });

/** Adds one resale facets response to `prices`. */
function addFacets(prices, body) {
  const cost = new Map();
  for (const offer of body?._embedded?.offer ?? []) {
    const price = Number(offer.totalPrice ?? offer.listPrice);
    if (price > 0) cost.set(offer.offerId, price);
  }
  for (const facet of body?.facets ?? []) {
    const offered = (facet.offers ?? []).map((id) => cost.get(id)).filter(Boolean);
    if (!facet.available || offered.length === 0) continue;
    const price = Math.min(...offered);
    for (const text of facet.places ?? []) for (const id of expandPlaces(text)) prices.seats.set(id, price);
    for (const id of facet.shapes ?? []) prices.sections.set(id, Math.min(price, prices.sections.get(id) ?? Infinity));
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

/** Adds what STANDARD_PRICE_READER returned to `prices`. */
function addStandard(prices, read) {
  for (const [id, price] of Object.entries(read?.seats ?? {})) prices.seats.set(id, price);
  for (const [name, price] of Object.entries(read?.sections ?? {})) prices.sectionNames.set(name, price);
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
  const SECTION = 'path[data-component="svg__section"]';
  const paintSeat = (el) => {
    const id = el.dataset.id || el.dataset.seatId || el.dataset.placeId || el.id;
    // Only seats the page itself shows as available: a sold seat keeps Ticketmaster's grey.
    const available = el.dataset.statuses === undefined || /available/i.test(el.dataset.statuses) && !/unavailable/i.test(el.dataset.statuses);
    const color = available ? colorOf(globalThis.__tsSeatPrices.seats[id]) : undefined;
    if (el.dataset.tsPrice === (color ?? '')) return color;
    el.dataset.tsPrice = color ?? '';
    if (color) {
      el.style.setProperty('fill', color, 'important');
      el.style.setProperty('fill-opacity', '1', 'important'); // the page fades some seats; a priced seat shows its full colour
      el.style.setProperty('stroke', '#111', 'important');
    } else { el.style.removeProperty('fill'); el.style.removeProperty('fill-opacity'); el.style.removeProperty('stroke'); }
    return color;
  };
  const paintSection = (el) => {
    const { sections, sectionNames } = globalThis.__tsSeatPrices;
    // Zoomed in, the page names a section "s_70:126" instead of "s_70".
    const resale = sections[String(el.dataset.sectionId).split(':')[0]];
    const standard = sectionNames[el.dataset.sectionName ?? String(el.dataset.sectionId).split(':')[1]];
    const color = colorOf(resale && standard ? Math.min(resale, standard) : resale ?? standard);
    if (el.dataset.tsPrice === (color ?? '')) return;
    el.dataset.tsPrice = color ?? '';
    // A tint, so the seat dots drawn on top of a section still stand out.
    if (color) { el.style.setProperty('fill', color, 'important'); el.style.setProperty('fill-opacity', '0.4', 'important'); }
    else { el.style.removeProperty('fill'); el.style.removeProperty('fill-opacity'); }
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
    each(SECTION, paintSection);
    // What the legend reports, so a map that stopped matching shows at once instead of looking unpriced.
    if (!roots) globalThis.__tsSeatCount = { painted, onMap, priced: Object.keys(globalThis.__tsSeatPrices.seats).length };
  };
  const legend = () => {
    let box = document.getElementById('__ts-seat-prices');
    if (!box) {
      if (globalThis.__tsSeatLegendClosed) return;
      box = document.createElement('div');
      box.id = '__ts-seat-prices';
      box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;font:500 12px/1.5 -apple-system,system-ui,sans-serif;padding:8px 12px;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.35)';
      document.body.append(box);
    }
    // Redrawn only when what it says changes: the redraw is itself a page change, and page changes
    // call this again, so redrawing every time kept the page busy forever.
    const key = JSON.stringify([globalThis.__tsSeatPrices.bands, globalThis.__tsSeatCount]);
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    const money = (n) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
    const close = Object.assign(document.createElement('button'), { type: 'button', textContent: '✕' });
    close.setAttribute('aria-label', 'Hide seat prices legend');
    close.style.cssText = 'all:unset;float:right;cursor:pointer;margin-left:12px';
    close.onclick = () => { globalThis.__tsSeatLegendClosed = true; box.remove(); };
    const title = Object.assign(document.createElement('div'), { textContent: 'Seat prices' });
    title.style.cssText = 'font-weight:700;margin-bottom:2px';
    title.prepend(close);
    // Every price has its own colour; the legend names at most ten of them, cheapest to dearest.
    const all = globalThis.__tsSeatPrices.bands;
    const shown = all.length <= 10 ? all : Array.from({ length: 10 }, (_, i) => all[Math.round(i * (all.length - 1) / 9)]);
    const count = globalThis.__tsSeatCount ?? { painted: 0, onMap: 0, priced: 0 };
    const status = Object.assign(document.createElement('div'), {
      textContent: count.priced === 0 ? 'Section prices only (zoom in for seats)'
        : count.onMap === 0 ? `${count.priced} seat prices read; zoom in to see the seats`
          : `${count.painted} of ${count.onMap} seats on screen coloured`,
    });
    status.id = '__ts-seat-count';
    status.style.cssText = 'margin-top:4px;opacity:.7;font-size:11px';
    box.replaceChildren(title, ...shown.map((band) => {
      const row = document.createElement('div');
      const dot = document.createElement('span');
      dot.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;background:${band.color}`;
      row.append(dot, band.from === band.to ? money(band.from) : `${money(band.from)} – ${money(band.to)}`);
      return row;
    }), status);
  };
  paint();
  legend();
  if (!first) return;
  // Seats are drawn as the map is zoomed and moved: what appears (or changes its status) is painted, and
  // the legend's count, which needs every seat, is taken again at most every 2 s.
  let changed = new Set();
  let queued = false;
  let recount = null;
  const ours = (node) => node.hasAttribute('data-fleet-ring') || node.closest('#__ts-seat-prices');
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
      recount ??= setTimeout(() => { recount = null; paint(); legend(); }, 2000);
    }, 150);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-statuses'] });
}

/** `prices` as built by addFacets. Returns the script to run in the page, or null with nothing to show. */
function buildSeatPriceScript(prices) {
  if (prices.seats.size === 0 && prices.sections.size === 0 && prices.sectionNames.size === 0) return null;
  const data = {
    seats: Object.fromEntries(prices.seats),
    sections: Object.fromEntries(prices.sections),
    sectionNames: Object.fromEntries(prices.sectionNames),
    bands: priceBands([...prices.seats.values(), ...prices.sections.values(), ...prices.sectionNames.values()]),
  };
  return `(${pagePaintSeats.toString()})(${JSON.stringify(data)})`;
}

module.exports = { newPrices, expandPlaces, addFacets, addStandard, STANDARD_PRICE_READER, priceBands, buildSeatPriceScript };
