'use strict';

// Returns the injected JavaScript that runs on ticketmaster.com event pages. The script watches the
// seatmap DOM for seats whose section/row/seat-number match the order details handed in via a
// placeholder ({ORDER_JSON}), rings them on the map (its status goes to TabSolo's order panel), and binds ⌘Enter / Ctrl-Enter
// to click the first match. It never auto-purchases: the human stays in the loop at the add-to-cart step.
//
// Covers both primary and verified-resale seatmaps (same host, different React trees). The selectors
// here are intentionally forgiving (text match + several data-attribute paths) because Ticketmaster
// A/B tests the DOM — expect maintenance when a selector stops matching.

// Section names, as whole words and numbers: "Sec 108" → [sec, 108], "FLR1" / "Floor 1" → [flr, 1].
// Comparing whole numbers is what keeps "8" from ever matching "108" or "108A".
const SECTION_FILLER = ['sec', 'sect', 'section', 'level', 'lvl', 'lower', 'upper', 'main'];
function sectionTokens(name) {
  return (String(name ?? '').toLowerCase().replace(/general admission/g, 'ga').replace(/floor/g, 'flr')
    // Marketplaces shorten what the map spells out (BALC 3 = Balcony 3).
    .replace(/balcony/g, 'balc').replace(/mezzanine/g, 'mezz').replace(/orchestra/g, 'orch').replace(/terrace/g, 'terr').replace(/plaza/g, 'plz').match(/[a-z]+|\d+/g) ?? [])
    .map((t) => (/^\d+$/.test(t) ? String(Number(t)) : t));
}

/**
 * The items whose section is the order's: the same name first ("108" = "108"), else the same once
 * words like Section / Level / Lower are set aside ("Sec 108" = "Lower Level 108"). More than one
 * answer means the map has look-alikes, and the caller must not guess between them.
 */
function pickSections(target, items, labelOf = (item) => item) {
  const filler = new Set(SECTION_FILLER);
  const named = (tokens) => tokens.filter((t) => !['sec', 'sect', 'section'].includes(t));
  const want = named(sectionTokens(target));
  if (want.length === 0) return [];
  const same = (a, b) => a.length === b.length && a.every((t, i) => t === b[i]);
  const exact = items.filter((item) => same(named(sectionTokens(labelOf(item))), want));
  if (exact.length) return exact;
  const core = (tokens) => tokens.filter((t) => !filler.has(t));
  const wantCore = core(want);
  if (wantCore.length === 0) return [];
  return items.filter((item) => same(core(sectionTokens(labelOf(item))), wantCore));
}

function buildSeatMatchScript(order) {
  const payload = JSON.stringify({
    section: String(order.section ?? '').trim(),
    row: String(order.row ?? '').trim(),
    lowSeat: Number(order.low_seat ?? order.lowSeat ?? 0) || null,
    highSeat: Number(order.high_seat ?? order.highSeat ?? order.low_seat ?? order.lowSeat ?? 0) || null,
    quantity: Number(order.quantity ?? 0) || null,
    orderId: String(order.order_id ?? order.orderId ?? ''),
    autoClick: Boolean(order.autoClick),
  });
  // The IIFE below runs in an isolated world: it shares the page's DOM, but Ticketmaster's own
  // scripts can't read the order or see this code.
  return `(() => {
    const ORDER = ${payload};
    const SECTION_FILLER = ${JSON.stringify(SECTION_FILLER)};
    ${sectionTokens.toString()}
    ${pickSections.toString()}
    const KEY = JSON.stringify(ORDER);
    if (window.__fleetSeatMatch === KEY) return; // already installed for this order as it stands
    window.__fleetSeatTeardown?.(); // another order (or this one before its seats were known): its marks go first
    window.__fleetSeatMatch = KEY;

    const norm = (s) => String(s ?? '').replace(/^(sec(tion)?\\s*|row\\s*|seat\\s*)/i, '').trim().toLowerCase();
    const targetSection = ORDER.section;
    const targetRow = norm(ORDER.row);
    const seats = [];
    if (ORDER.lowSeat && ORDER.highSeat) {
      for (let s = ORDER.lowSeat; s <= ORDER.highSeat; s++) seats.push(String(s));
    } else if (ORDER.lowSeat) {
      seats.push(String(ORDER.lowSeat));
    }

    // ----- Status --------------------------------------------------------------------------------
    // What was found is told in TabSolo's own order panel (main reads it from here, a world the page
    // can't see): the page itself gets no box.
    const setStatus = (text, tone = '#8e8e93') => { window.__fleetSeatStatus = { orderId: ORDER.orderId, text, tone }; };
    setStatus(\`Looking for Sec \${ORDER.section || '?'} Row \${ORDER.row || '?'} on the map…\`);

    // ----- Section matching ----------------------------------------------------------------------
    // Two shapes, both from live Ticketmaster pages: the whole-venue map draws each section as
    // <path data-component="svg__section" data-section-id="s_2:108"> (the name sometimes in
    // data-section-name), and zoomed in, <g data-section-name="108"> holds that section's rows and seats.
    // Fallback: quickpicks-style tiles seen on resale and some primary variants.
    const sectionName = (el) => el.getAttribute('data-section-name') || (el.getAttribute('data-section-id') || '').split(':')[1] || '';
    const findSectionGroups = () => Array.from(document.querySelectorAll('[data-section-name], [data-component="svg__section"]'));
    const findSectionTiles = () => Array.from(document.querySelectorAll(
      '[data-bdd="quickpick-section"], [data-bdd*="section-tile"], [aria-label*="Section"]'
    ));

    // A tile's text also carries prices and counts, so only the words after "Section" name it.
    const tileSection = (el) => el.getAttribute('data-section-name')
      || (/sec(?:tion)?\\s*([\\w-]+(?:\\s+[a-z]+\\b)?)/i.exec(el.getAttribute('aria-label') || el.textContent || '') ?? [])[1] || '';
    // Every element of the order's one section (its shape on the map and its seat group). Two different
    // names that both fit are look-alikes: reported, never guessed.
    let lookAlikes = 0;
    const oneSection = (found, nameOf) => {
      const names = new Set(found.map((el) => sectionTokens(nameOf(el)).join(' ')));
      lookAlikes = names.size > 1 ? names.size : 0;
      return names.size === 1 ? found : [];
    };
    const sectionGroups = () => oneSection(pickSections(targetSection, findSectionGroups(), sectionName), sectionName);
    // Some maps name a section only by the number drawn on it: find that label, then the section shape
    // under it. A label that sits on several shapes (a row number, say) is a look-alike, not a guess.
    const SHAPE = '[data-component="svg__section"], [data-section-id], [data-section-name]';
    const labelledSections = () => {
      const shapes = new Set();
      for (const label of pickSections(targetSection, Array.from(document.querySelectorAll('svg text')), (el) => el.textContent)) {
        if (label.closest('[data-component="svg__row"], [data-component="svg__seat"]')) continue;
        const box = label.getBoundingClientRect();
        if (!box.width) continue;
        const under = document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2).filter((el) => el !== label && !el.hasAttribute('data-fleet-ring'));
        // A named shape, else the plain shape the number is drawn on, else the number itself.
        shapes.add(under.find((el) => el.matches?.(SHAPE)) ?? under.find((el) => /^(path|polygon|rect)$/i.test(el.tagName) && el.closest('svg')) ?? label);
      }
      lookAlikes = shapes.size > 1 ? shapes.size : 0;
      return shapes.size === 1 ? [...shapes] : [];
    };
    const matchSection = () => {
      if (!targetSection) return [];
      let found = sectionGroups();
      if (!found.length && !lookAlikes) found = labelledSections();
      return found.length || lookAlikes ? found : oneSection(pickSections(targetSection, findSectionTiles(), tileSection), tileSection);
    };
    // The ticket list beside the map ("Sec 115 • Row 16 … $94.58"): the order's own listings, marked.
    const LISTING = /\\bsec(?:tion)?\\s+([\\w-]+)\\s*[•·,|-]?\\s*row\\s+([\\w-]+)/i;
    const matchListings = () => {
      if (!targetSection) return [];
      const cards = new Set();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (/\\bsec/i.test(n.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement?.closest('svg')) continue;
        // The section and row are often in separate spans: climb until both are in one element.
        let el = node.parentElement;
        for (let up = 0; el && up < 4 && !LISTING.test(el.textContent); up++) el = el.parentElement;
        const m = el && LISTING.exec(el.textContent);
        if (!m || el.textContent.length > 400) continue;
        if (pickSections(targetSection, [m[1]]).length !== 1 || (targetRow && norm(m[2]) !== targetRow)) continue;
        cards.add(el.closest('li, [role="listitem"], [role="option"], [data-bdd*="offer"], a, button') ?? el);
      }
      return [...cards];
    };
    // The order's row inside its section, shown even when none of its seats are free.
    const matchRows = (sections) => (targetRow
      ? sections.flatMap((s) => Array.from(s.querySelectorAll('[data-component="svg__row"]'))).filter((el) => norm(el.getAttribute('data-row-name')) === targetRow)
      : []);

    // ----- Seat matching ------------------------------------------------------------------------
    // Real TM seatmap DOM, confirmed from a live recording:
    //   <g data-section-name="108">
    //     <g data-component="svg__row" data-row-name="M">
    //       <circle data-component="svg__seat" data-seat-name="5" class="seat is-available ...">
    // Selected seats are wrapped in a <g data-component="svg__seat"> that contains a <circle>+<path>.
    // Only "is-available" seats are buyable; everything else is sold / held / filtered out. Current
    // Ticketmaster maps carry that token in data-statuses ("is-available is-filtered primary") and style
    // the <circle> with a hashed class; older primary/resale maps put "is-available" in class itself.
    const isAvailableSeat = (el) => ((el.getAttribute('data-statuses') || '') + ' ' + (el.getAttribute('class') || '')).includes('is-available');

    const matchSeats = () => {
      const matches = [];
      // Without seat numbers the row is marked and the rep picks: every free seat in it is not the order.
      if (seats.length === 0) return matches;
      // Scope to the target section when we know it so a Row M in another section can't match by accident.
      const scopes = targetSection ? sectionGroups() : [document];
      if (scopes.length === 0) return matches;

      for (const scope of scopes) {
        // Primary path: SVG seatmap on event pages.
        const rows = scope.querySelectorAll('[data-component="svg__row"]');
        for (const rowEl of rows) {
          const rowName = norm(rowEl.getAttribute('data-row-name'));
          if (targetRow && rowName !== targetRow) continue;
          for (const seat of rowEl.querySelectorAll('[data-component="svg__seat"]')) {
            const seatName = seat.getAttribute('data-seat-name');
            if (!seatName) continue;
            if (seats.length > 0 && !seats.includes(String(seatName))) continue;
            if (!isAvailableSeat(seat)) continue;
            matches.push(seat);
          }
        }
        if (matches.length > 0) continue;

        // Fallback (older primary + verified resale): offer-card list rendered as <div role="option">
        // or <li> with the full "Section X, Row Y, Seat Z" string in aria-label.
        for (const el of scope.querySelectorAll('[aria-label*="Row"], [role="option"]')) {
          const label = el.getAttribute('aria-label') || el.textContent || '';
          const m = /section\\s*([\\w\\-]+)[^a-z0-9]*row\\s*([\\w\\-]+)[^a-z0-9]*seat\\s*(\\d+)/i.exec(label);
          if (!m) continue;
          const r = norm(m[2]), s = m[3];
          if (targetSection && pickSections(targetSection, [m[1]]).length !== 1) continue;
          if (targetRow && r !== targetRow) continue;
          if (seats.length > 0 && !seats.includes(String(s))) continue;
          matches.push(el);
        }
      }
      return [...new Set(matches)]; // a section's shape and its seat group can both hold the same seat
    };

    // SVG <circle> + React synthetic events: a plain el.click() often doesn't register. Dispatch a
    // full mousedown/mouseup/click triple centered on the element so React's root listener fires.
    const clickSeatElement = (el) => {
      try {
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window, button: 0 }));
        }
      } catch (_) {
        try { el.click(); } catch (_) {}
      }
    };

    // ----- Highlighter --------------------------------------------------------------------------
    // Map shapes don't draw CSS outlines, so the order's section, row and seats each get a ring drawn into
    // the map itself: it moves and zooms with the map and never blocks a click. Not animated: an animation
    // redraws the whole map every frame, which on a big map is most of the computer's time.
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const ring = (el, color, fill) => {
      const box = el.getBBox();
      if (!box.width && !box.height) return false;
      const pad = Math.min(12, Math.max(box.width, box.height) * 0.08) + 1.5;
      const rect = document.createElementNS(SVG_NS, 'rect');
      const attrs = {
        x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad, rx: pad,
        fill: color, 'fill-opacity': fill, stroke: color, 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke',
        'pointer-events': 'none', 'data-fleet-ring': '1',
      };
      for (const [k, v] of Object.entries(attrs)) rect.setAttribute(k, v);
      if (el.getAttribute('transform')) rect.setAttribute('transform', el.getAttribute('transform'));
      el.after(rect);
      return rect;
    };
    // Zoomed in, a box is the wrong shape: rows run diagonally or curve, and a box round one row covers its
    // neighbours. So a row gets a highlighter stroke through its own seats, a section an outline round them.
    const SEAT_SEL = '[data-component="svg__seat"]';
    const setAttrs = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); };
    const seatCentres = (el, space) => {
      const toSpace = space.getScreenCTM()?.inverse();
      if (!toSpace) return [];
      const out = [];
      for (const seat of el.querySelectorAll(SEAT_SEL)) {
        const m = seat.getScreenCTM();
        if (!m) continue;
        const toHere = toSpace.multiply(m);
        const b = seat.getBBox();
        const p = new DOMPoint(b.x + b.width / 2, b.y + b.height / 2).matrixTransform(toHere);
        out.push({ x: p.x, y: p.y, r: (Math.max(b.width, b.height) / 2) * Math.hypot(toHere.a, toHere.b), n: Number(seat.getAttribute('data-seat-name')) });
      }
      return out;
    };
    const hull = (pts) => {
      const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
      if (p.length < 3) return p;
      const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
      const half = (list) => { const h = []; for (const q of list) { while (h.length >= 2 && cross(h[h.length - 2], h[h.length - 1], q) <= 0) h.pop(); h.push(q); } h.pop(); return h; };
      return half(p).concat(half(p.reverse()));
    };
    const trace = (el, color, fill, kind) => {
      const space = el.parentNode;
      if (!(space instanceof SVGGraphicsElement)) return false;
      const pts = seatCentres(el, space);
      if (pts.length < 2) return false;
      const r = Math.max(...pts.map((p) => p.r)) || 4;
      let shape;
      if (kind === 'row') {
        if (pts.every((p) => Number.isFinite(p.n))) pts.sort((a, b) => a.n - b.n);
        shape = document.createElementNS(SVG_NS, 'polyline');
        setAttrs(shape, { points: pts.map((p) => p.x + ',' + p.y).join(' '), fill: 'none', stroke: color, 'stroke-opacity': 0.65, 'stroke-width': r * 3.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      } else {
        const cx = pts.reduce((t, p) => t + p.x, 0) / pts.length, cy = pts.reduce((t, p) => t + p.y, 0) / pts.length;
        const pad = r * 2.5;
        const points = hull(pts).map((p) => { const d = Math.hypot(p.x - cx, p.y - cy) || 1; return (p.x + (p.x - cx) / d * pad) + ',' + (p.y + (p.y - cy) / d * pad); });
        shape = document.createElementNS(SVG_NS, 'polygon');
        setAttrs(shape, { points: points.join(' '), fill: color, 'fill-opacity': fill, stroke: color, 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round' });
      }
      setAttrs(shape, { 'pointer-events': 'none', 'data-fleet-ring': '1' });
      el.before(shape); // behind the seats, so they stay visible and clickable
      return shape;
    };
    const highlighted = new Set();
    const rings = new Map(); // marked element -> its ring
    const highlight = (el, color, fill, kind) => {
      if (highlighted.has(el)) return;
      highlighted.add(el);
      el.setAttribute('data-fleet-match', '1');
      let drawn = false;
      try { drawn = el instanceof SVGGraphicsElement && ((kind !== 'seat' && trace(el, color, fill, kind)) || ring(el, color, fill)); } catch (_) {}
      if (drawn) rings.set(el, drawn);
      // A few pulses when it appears catch the eye; then it holds still, since a pulse that never stops
      // makes the browser redraw the whole map all the time.
      if (drawn && (kind === 'section' || kind === 'row')) {
        try { drawn.animate([{ opacity: 1 }, { opacity: 0.2 }, { opacity: 1 }], { duration: 700, iterations: 4, easing: 'ease-in-out' }); } catch (_) {}
      }
      if (!drawn) {
        el.style.outline = \`3px solid \${color}\`;
        el.style.outlineOffset = '2px';
        el.style.boxShadow = \`0 0 0 6px \${color}40\`;
      }
    };
    const unmark = (el) => {
      rings.get(el)?.remove();
      rings.delete(el);
      highlighted.delete(el);
      el.removeAttribute('data-fleet-match');
      el.style.removeProperty('outline');
      el.style.removeProperty('box-shadow');
    };
    // Each kind of mark shows exactly what was found this time: a mark whose element is no longer the
    // answer (the map zoomed, a seat sold) goes, so marks never pile up.
    const marks = { section: new Set(), row: new Set(), seat: new Set(), listing: new Set() };
    const mark = (kind, els, color, fill) => {
      const next = new Set(els);
      for (const el of marks[kind]) if (!next.has(el)) unmark(el);
      for (const el of next) highlight(el, color, fill, kind);
      marks[kind] = next;
    };
    const SECTION_COLOR = '#ff2d55', ROW_COLOR = '#ffcc00', SEAT_COLOR = '#30d158';

    let activeMatches = [];
    let shownSection = false;
    let shownListing = false;
    let seatClicked = false;
    let cartClicked = false;

    // ----- Add-to-cart / Reserve finder (auto-click branch) -------------------------------------
    // From a live TM recording the real labels on the event page are "Reserve Tickets" (post-seat)
    // and later "Proceed to Payment" on checkout. Keep a wider needle so other TM variants still
    // match. Visible + enabled + inside the document is required so we don't press hidden templates.
    const findAddToCart = () => {
      const candidates = Array.from(document.querySelectorAll(
        '[data-bdd*="cta"], [data-bdd*="add-to-cart"], [data-bdd*="reserve"], [data-bdd*="checkout"], ' +
        'button, [role="button"], a.btn-primary, a[role="button"]'
      )).filter((el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.offsetParent !== null);
      const text = (el) => (el.textContent || el.getAttribute('aria-label') || '').trim();
      // "Select …" only picks an offer and "Close …" shuts the panel — never the cart step itself.
      const real = candidates.filter((el) => !/^(select|close)\b/i.test(text(el)));
      // Ticketmaster varies the final button: Reserve / Add / Add to Cart / Proceed to Payment … . Match a
      // strong cart phrase anywhere first, else a whole-label short CTA (so a stray word can't trigger it).
      const strong = /\b(add to (cart|order)|proceed to (payment|checkout)|continue to checkout|place (order|in cart)|complete (order|purchase))\b/i;
      const exact = /^(reserve( tickets?)?|add|add \d+( tickets?)?|add to (cart|order)|proceed to payment|place order|checkout|get tickets?)$/i;
      return real.find((el) => strong.test(text(el))) || real.find((el) => exact.test(text(el))) || null;
    };

    const scan = () => {
      // The order's section and row are marked whenever they are on the map, seats free or not.
      const sections = matchSection();
      const rows = matchRows(sections);
      const listings = matchListings();
      // One ring per section: its seat group when zoomed in, else its outline on the venue map.
      const groups = sections.filter((el) => el.querySelector('[data-component="svg__row"]'));
      mark('section', groups.length ? groups : sections, SECTION_COLOR, 0.12);
      mark('row', rows, ROW_COLOR, 0.2);
      mark('listing', listings, SECTION_COLOR, 0);
      if (sections.length && !shownSection) {
        shownSection = true;
        try { sections[0].scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
        if (ORDER.autoClick) { try { sections[0].click(); } catch (_) {} }
      }
      if (listings.length && !shownListing) {
        shownListing = true;
        try { listings[0].scrollIntoView({ block: 'nearest' }); } catch (_) {}
      }
      const found = matchSeats();
      activeMatches = found;
      mark('seat', found, SEAT_COLOR, 0.35);
      if (found.length > 0) {
        // Fewer free seats than the order needs is said plainly, in orange, not as a match.
        const short = seats.length > found.length;
        setStatus(short
          ? \`Only \${found.length} of \${seats.length} seats free: Sec \${ORDER.section} Row \${ORDER.row} Seats \${seats.join(', ')}\`
          : \`✓ Match: Sec \${ORDER.section} Row \${ORDER.row} Seat\${seats.length > 1 ? 's' : ''} \${seats.join(', ') || '?'} \${ORDER.autoClick ? '(auto-clicking)' : '(⌘ Enter)'}\`, short ? '#ff9f0a' : '#30d158');
        if (ORDER.autoClick && !seatClicked) {
          seatClicked = true;
          // Click each matched seat in turn — matters when the order has a seat range (buddy pass):
          // TM lets you select each seat separately and the Reserve button activates once the quantity
          // in the cart matches. Space clicks ~120ms apart so React has time to accept each one.
          activeMatches.forEach((el, i) => setTimeout(() => clickSeatElement(el), i * 120));
          setStatus(\`Clicked \${activeMatches.length} seat(s). Waiting for Reserve…\`, '#30d158');
        }
      } else if (lookAlikes) {
        setStatus(\`\${lookAlikes} sections look like Sec \${ORDER.section}. Check the map: no seat is picked for you.\`, '#ff9f0a');
      } else if (rows.length) {
        setStatus(\`Sec \${ORDER.section} · Row \${ORDER.row} marked\${seats.length ? \`. Seats \${seats.join(', ')} are not free\` : ''}.\`, '#ffcc00');
      } else if (sections.length || listings.length) {
        const where = [sections.length && 'on the map', listings.length && \`\${listings.length} listing\${listings.length === 1 ? '' : 's'} in the list\`].filter(Boolean).join(' and ');
        setStatus(\`Sec \${ORDER.section} Row \${ORDER.row || '?'} marked \${where}.\${sections.length ? ' Zoom in to see the row.' : ''}\`, '#ffcc00');
      } else {
        setStatus(\`Sec \${ORDER.section} Row \${ORDER.row || '?'} is not on this map or list yet. Scroll the list or zoom the map.\`, '#ff9f0a');
      }
      if (ORDER.autoClick && seatClicked && !cartClicked) {
        const cta = findAddToCart();
        if (cta) {
          cartClicked = true;
          try { cta.click(); } catch {}
          setStatus(\`Clicked \"\${(cta.textContent || '').trim()}\". Finish checkout manually.\`, '#30d158');
        }
      }
    };

    // ----- Observer: rescan on DOM mutations ----------------------------------------------------
    // Our own rings coming and going are not the seat map changing; rescanning on our own changes
    // looped forever and froze the page as soon as a match was found.
    // The page changes many times a second while the map moves: one rescan per 300 ms is plenty.
    const ours = (r) => [...r.addedNodes, ...r.removedNodes].every((n) => n.nodeType === 1 && n.hasAttribute('data-fleet-ring'));
    let rescan = null;
    const observer = new MutationObserver((records) => {
      if (records.every(ours) || rescan) return;
      // A tab in the background is not looked at: it rescans when it comes forward.
      rescan = setTimeout(() => { rescan = null; if (!document.hidden) scan(); }, 300);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: false });
    const onShow = () => { if (!document.hidden) scan(); };
    document.addEventListener('visibilitychange', onShow);
    scan();

    // ----- ⌘/Ctrl + Enter to click the first match ---------------------------------------------
    const keyHandler = (event) => {
      if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey)) return;
      if (activeMatches.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      // Part of an order is a wrong order: with seats missing, the rep picks by hand.
      if (seats.length > activeMatches.length) {
        setStatus(\`Not clicked: only \${activeMatches.length} of \${seats.length} seats are free. Choose by hand.\`, '#ff9f0a');
        return;
      }
      activeMatches.forEach((el, i) => setTimeout(() => clickSeatElement(el), i * 120));
      setStatus(\`Clicked \${activeMatches.length} seat(s) in \${ORDER.section ? 'Sec ' + ORDER.section : 'match'}. Finish the purchase manually.\`, '#30d158');
    };
    document.addEventListener('keydown', keyHandler, true);

    // ----- Teardown on navigation ---------------------------------------------------------------
    const teardown = () => {
      observer.disconnect();
      document.removeEventListener('keydown', keyHandler, true);
      document.removeEventListener('visibilitychange', onShow);
      window.__fleetSeatStatus = null;
      document.querySelectorAll('[data-fleet-ring]').forEach((el) => el.remove());
      for (const el of [...highlighted]) unmark(el);
    };
    window.__fleetSeatTeardown = teardown;
    window.addEventListener('beforeunload', teardown, { once: true });
  })();`;
}

module.exports = { buildSeatMatchScript, pickSections, sectionTokens };
