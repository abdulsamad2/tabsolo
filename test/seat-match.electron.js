'use strict';

// The seat finder on a sample seat map, as it runs on Ticketmaster: in an isolated world, it marks the
// order's section and row (8 is not 108), never freezes the page, and clicks whole orders with ⌘ Enter.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');
const { buildSeatMatchScript } = require('../src/seat-match-script');

// Like Ticketmaster: section shapes for the whole venue, and seat groups for the sections in view.
const MAP = (a, b, bSeats = 'is-available') => `<svg width="420" height="200" viewBox="0 0 420 200">
<path data-component="svg__section" data-section-id="s_1:${a}" d="M10 10h180v180H10z" fill="#ddd"/>
<path data-component="svg__section" data-section-id="s_2:${b}" d="M220 10h180v180H220z" fill="#ddd"/>
<g data-section-name="${a}"><g data-component="svg__row" data-row-name="M"><circle id="a5" data-component="svg__seat" data-seat-name="5" class="seat is-available" cx="60" cy="100" r="6"/></g></g>
<g data-section-name="${b}">
  <g data-component="svg__row" data-row-name="L"><circle data-component="svg__seat" data-seat-name="5" class="seat is-available" cx="270" cy="70" r="6"/></g>
  <g data-component="svg__row" data-row-name="M"><circle id="b5" data-component="svg__seat" data-seat-name="5" class="seat ${bSeats}" cx="270" cy="100" r="6"/><circle id="b6" data-component="svg__seat" data-seat-name="6" class="seat ${bSeats}" cx="290" cy="100" r="6"/></g>
</g></svg>`;

// One page for every case (a second renderer can't start in some sandboxes): each case swaps the map.
let win;
let order = 0;
const run = (sections, section, bSeats, seatsKnown = true) => runPage(MAP(...sections, bSeats), { section, row: 'M', ...(seatsKnown && { low_seat: 5, high_seat: 6 }) });
async function runPage(html, orderFields) {
  if (!win) {
    win = new BrowserWindow({ show: false, width: 460, height: 260 });
    await win.loadURL('data:text/html,<body style="margin:0"></body>');
  }
  // The last case's finder stops, then the new map goes in.
  await win.webContents.executeJavaScriptInIsolatedWorld(7302, [{ code: 'window.__fleetSeatTeardown?.()' }]);
  // A case may set window.__onSeatClick to react to a click (e.g. reveal Reserve once seats are picked);
  // it survives this reset, unlike document.onclick, which we own.
  await win.webContents.executeJavaScript(`window.clicks = []; document.body.innerHTML = ${JSON.stringify(html)};
    document.onclick = (e) => { clicks.push(e.target.id); window.__onSeatClick && window.__onSeatClick(e); }; 0`);
  // A page frozen by the finder never answers: give it a deadline instead of hanging the suite.
  await Promise.race([
    win.webContents.executeJavaScriptInIsolatedWorld(7302, [{ code: buildSeatMatchScript({ ...orderFields, order_id: String(++order) }) }], true),
    new Promise((_, reject) => setTimeout(() => reject(new Error('the seat finder froze the page')), 5000)),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const before = await win.webContents.executeJavaScript(`({
    marked: [...document.querySelectorAll('[data-fleet-match]')].map((e) => e.id || e.dataset.sectionName || e.dataset.sectionId || 'row ' + e.dataset.rowName),
    rings: document.querySelectorAll('[data-fleet-ring]').length,
    ringShapes: [...document.querySelectorAll('[data-fleet-ring]')].map((r) => r.tagName).sort().join(' '),
    pulses: [...document.querySelectorAll('[data-fleet-ring]')].map((r) => r.tagName + ':' + r.getAnimations().map((a) => a.effect.getTiming().iterations).join()).sort().join(' '),
    pageSeesOrder: typeof window.__fleetSeatMatch,
    pageBoxes: document.querySelectorAll('body > div, html > div').length,
  })`);
  // What the order panel shows comes from the finder's own world.
  const status = () => win.webContents.executeJavaScriptInIsolatedWorld(7302, [{ code: 'window.__fleetSeatStatus?.text' }]);
  before.banner = await status();
  if (process.env.SEAT_SHOT) fs.writeFileSync(`${process.env.SEAT_SHOT}-${order}.png`, (await win.webContents.capturePage()).toPNG());
  // ⌘Enter tests the manual click path; a case that auto-clicks (autoClick/grab) has already clicked, so
  // sending it would just re-click the same seats. Always wait, so an auto-click's Reserve press lands.
  if (!orderFields.autoClick && !orderFields.grab) win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter', modifiers: ['meta'] });
  await new Promise((resolve) => setTimeout(resolve, 600));
  return { ...before, after: await status(), clicks: await win.webContents.executeJavaScript('clicks') };
}

app.whenReady().then(async () => {
  try {
    const found = await run(['8', '108'], '108');
    assert.deepEqual(found.marked, ['108', 'row M', 'b5', 'b6'], 'section 108 (one ring: its seat group), its row M, seats 5-6; nothing of section 8');
    assert.equal(found.rings, 4, 'each drawn as a ring on the map');
    assert.equal(found.pulses, 'polygon:4 polyline:4 rect: rect:', 'section and row pulse four times when they appear, then stop; seats do not');
    assert.equal(found.ringShapes, 'polygon polyline rect rect', 'zoomed in, the section is outlined round its seats and the row is a line along them, never a box that takes in other rows');
    assert.equal(found.pageBoxes, 0, 'no TabSolo box on the page');
    assert.equal(found.banner, '✓ Match: Sec 108 Row M Seats 5, 6 (⌘ Enter)');
    assert.equal(found.pageSeesOrder, 'undefined', "the page can't read the order");
    assert.deepEqual(found.clicks, ['b5', 'b6']);
    // Zoomed out, the seats go: the ring moves to the section's outline, and the old rings leave with them.
    await win.webContents.executeJavaScript(`document.querySelectorAll('g[data-section-name]').forEach((g) => g.remove()); 0`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.deepEqual(await win.webContents.executeJavaScript(`[[...document.querySelectorAll('[data-fleet-match]')].map((e) => e.dataset.sectionId), document.querySelectorAll('[data-fleet-ring]').length]`), [['s_2:108'], 1]);

    const sold = await run(['8', '108'], '108', 'is-sold');
    assert.deepEqual([sold.marked, sold.banner, sold.clicks], [['108', 'row M'], 'Sec 108 · Row M marked. Seats 5, 6 are not free.', []], 'section and row marked even with the seats sold');

    const short = await run(['8', '108'], '8');
    assert.deepEqual([short.marked, short.after, short.clicks], [['8', 'row M', 'a5'], 'Not clicked: only 1 of 2 seats are free. Choose by hand.', []], 'half an order is never clicked');

    const noSeats = await run(['8', '108'], '108', 'is-available', false);
    assert.deepEqual([noSeats.marked, noSeats.banner, noSeats.clicks], [['108', 'row M'], 'Sec 108 · Row M marked.', []], 'seat numbers unknown: the row is marked, no seat is picked');

    // A map that names sections only by the number drawn on them, with the ticket list beside it.
    const labelled = await runPage(`<svg width="420" height="200" viewBox="0 0 420 200">
      <path id="shape8" data-component="svg__section" data-section-id="s_1" d="M10 10h180v180H10z" fill="#ddd"/>
      <path id="shape115" data-component="svg__section" data-section-id="s_2" d="M220 10h180v180H220z" fill="#ddd"/>
      <text x="100" y="100" pointer-events="none">8</text><text x="310" y="100" pointer-events="none">115</text></svg>
      <ul><li id="l1"><span>Sec 117</span> • <span>Row 16</span> $94</li><li id="l2"><span>Sec 115</span> • <span>Row 16</span> $99</li><li id="l3">Sec 115 • Row 17 $90</li></ul>`, { section: '115', row: '16' });
    assert.deepEqual([labelled.marked, labelled.banner], [['shape115', 'l2'], 'Sec 115 Row 16 marked on the map and 1 listing in the list. Zoom in to see the row.'], 'section found by its number; only its Row 16 listing marked');

    const lookAlikes = await run(['Upper 108', 'Lower 108'], '108');
    assert.deepEqual([lookAlikes.marked, lookAlikes.clicks], [[], []], 'look-alike sections: nothing picked');

    await win.webContents.executeJavaScript(`window.__onSeatClick = (e) => { if (e.target.id === 'b6' && !document.querySelector('#reserve')) {
      const b = document.createElement('button'); b.id = 'reserve'; b.setAttribute('data-bdd', 'offer-card-cta'); b.textContent = 'Reserve Tickets'; document.body.append(b); } }; 0`);
    const auto = await runPage(MAP('8', '108'), { section: '108', row: 'M', low_seat: 5, high_seat: 6, autoClick: true });
    assert.deepEqual(auto.clicks, ['b5', 'b6', 'reserve'], 'both seats, then the Reserve button that appeared');
    assert.equal(auto.after, 'Clicked "Reserve Tickets". Finish checkout manually.');
    console.log('✔ seat finder');
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});
