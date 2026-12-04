'use strict';

// Colours the seats on a Ticketmaster seat map by price. The page's own availability data (the
// "facets" response, read in main.js) says which seats each offer covers and what the offer costs;
// the seats are <circle data-component="svg__seat" data-id="…"> and the sections
// <path data-component="svg__section" data-section-id="…">. Ticketmaster changes its pages: expect
// maintenance when those names stop matching.

/** Cheapest first: the scale every price's colour is mixed from. */
const BAND_COLORS = ['#1a9850', '#91cf60', '#fee08b', '#fc8d59', '#d73027'];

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
  const colorOf = (price) => globalThis.__tsSeatPrices.bands.find((band) => price <= band.to)?.color;
  const paint = () => {
    const { seats, sections, sectionNames } = globalThis.__tsSeatPrices;
    // Only seats the page itself shows as available: a sold seat keeps Ticketmaster's grey.
    for (const el of document.querySelectorAll('circle[data-component="svg__seat"]')) {
      const color = /is-available/.test(el.dataset.statuses) ? colorOf(seats[el.dataset.id || el.id]) : undefined;
      if (el.dataset.tsPrice === (color ?? '')) continue;
      el.dataset.tsPrice = color ?? '';
      if (color) { el.style.setProperty('fill', color, 'important'); el.style.setProperty('stroke', '#222', 'important'); }
      else { el.style.removeProperty('fill'); el.style.removeProperty('stroke'); }
    }
    for (const el of document.querySelectorAll('path[data-component="svg__section"]')) {
      // Zoomed in, the page names a section "s_70:126" instead of "s_70".
      const resale = sections[String(el.dataset.sectionId).split(':')[0]];
      const standard = sectionNames[el.dataset.sectionName ?? String(el.dataset.sectionId).split(':')[1]];
      const color = colorOf(resale && standard ? Math.min(resale, standard) : resale ?? standard);
      if (el.dataset.tsPrice === (color ?? '')) continue;
      el.dataset.tsPrice = color ?? '';
      // A tint, so the seat dots drawn on top of a section still stand out.
      if (color) { el.style.setProperty('fill', color, 'important'); el.style.setProperty('fill-opacity', '0.4', 'important'); }
      else { el.style.removeProperty('fill'); el.style.removeProperty('fill-opacity'); }
    }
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
    box.replaceChildren(title, ...shown.map((band) => {
      const row = document.createElement('div');
      const dot = document.createElement('span');
      dot.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;background:${band.color}`;
      row.append(dot, band.from === band.to ? money(band.from) : `${money(band.from)} – ${money(band.to)}`);
      return row;
    }));
  };
  paint();
  legend();
  if (!first) return;
  // Seats are drawn as the map is zoomed and moved, so paint again whenever the map changes.
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; paint(); }, 150);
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
