'use strict';

const $ = (selector) => document.querySelector(selector);

const launcher = $('#launcher');
const browser = $('#browser');
const form = $('#launch-form');
const launchError = $('#launch-error');
const tabsEl = $('#tabs');
const address = $('#address');
const panel = $('#panel');
const noteEl = $('#note');

const PANEL_WIDTH = 320;

let state = { mode: 'launcher', tabs: [], selectedId: null, perTabProxies: false, regions: [] };
let palette = [];
let snippets = [];
let editingSnippets = false;
let profiles = [];
const checkedProfiles = new Set();
// An order's event search waiting for the user to pick a profile (the tab opens in that profile's session).
let pendingSearch = null;

const command = (name, tabId, arg) => window.fleet.command(name, tabId, arg);

// ---------- Launcher ----------

function fillForm(config) {
  for (const element of form.elements) {
    if (!element.name) continue;
    const value = element.name.split('.').reduce((object, key) => object?.[key], config);
    if (element.type === 'radio') element.checked = element.value === value;
    else if (element.type === 'checkbox') element.checked = Boolean(value);
    else if (value !== undefined) element.value = value;
  }
  applyTheme(config.theme);
  showProxyFields();
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = ['light', 'dark'].includes(theme) ? theme : 'system';
}

function readForm() {
  const config = { rotating: {} };
  for (const element of form.elements) {
    if (!element.name || (element.type === 'radio' && !element.checked)) continue;
    let value = element.value;
    if (element.type === 'number') value = Number(value);
    if (element.type === 'checkbox') value = element.checked;
    const [key, subkey] = element.name.split('.');
    if (subkey) {
      config[key] ??= {};
      config[key][subkey] = value;
    }
    else config[key] = value;
  }
  return config;
}

function showProxyFields() {
  const source = form.elements.proxySource.value;
  for (const group of form.querySelectorAll('[data-source]')) {
    group.hidden = group.dataset.source !== source;
  }
  form.querySelector('[data-needs-proxy]').hidden = source === 'none';
}

function showLaunchError(message) {
  launchError.textContent = message ?? '';
  launchError.hidden = !message;
}

form.addEventListener('change', (event) => {
  if (event.target.name === 'proxySource') showProxyFields();
  if (event.target.name === 'theme') applyTheme(event.target.value);
  showLaunchError(null);
});

// Scan the proxy list in-place: route a request through each entry to ipquery.io, remove the ones
// flagged (datacenter/VPN/TOR/known-proxy/risk≥70/unreachable), and leave the cleaned list in the
// textarea so the user can review before launching. The check runs in the main process; this view
// just updates the status line and swaps the textarea content when it finishes.
const proxyCheckBtn = $('#proxy-check-btn');
const proxyCheckStatus = $('#proxy-check-status');
if (proxyCheckBtn) {
  proxyCheckBtn.addEventListener('click', async () => {
    const textarea = form.elements.proxyList;
    const text = textarea.value.trim();
    if (!text) {
      proxyCheckStatus.textContent = 'Paste at least one proxy first.';
      return;
    }
    proxyCheckBtn.disabled = true;
    proxyCheckStatus.textContent = 'Checking…';
    try {
      const result = await window.fleet.scanProxyText(text);
      if (result?.error) {
        proxyCheckStatus.textContent = result.error;
        return;
      }
      textarea.value = result.cleanedText;
      const remaining = result.total - result.removed;
      proxyCheckStatus.textContent = result.removed === 0
        ? `All ${result.total} proxies passed.`
        : remaining === 0
          ? `⚠ All ${result.total} failed and were removed — no usable proxies left. Add working proxies before launching.`
          : `Removed ${result.removed} of ${result.total}; ${remaining} remain.`;
    } catch (error) {
      proxyCheckStatus.textContent = `Check failed: ${error?.message || 'unknown error'}`;
    } finally {
      proxyCheckBtn.disabled = false;
    }
  });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if ((state.groups?.length ?? 0) > 1 && !form.querySelector('[name="group"]:checked')) {
    showLaunchError('Choose the group of accounts to work in.');
    $('#launch-group').scrollIntoView({ block: 'nearest' });
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    showLaunchError(await window.fleet.launch(readForm()));
  } catch (error) {
    // A rejected launch() used to vanish as an unhandled rejection with no visible feedback.
    showLaunchError(error?.message || 'Launch failed. Check the logs and try again.');
  } finally {
    button.disabled = false;
  }
});

// ---------- Tab strip & toolbar ----------

function selectedTab() {
  return state.tabs.find((tab) => tab.id === state.selectedId) ?? null;
}

function formatRemaining(endsAt) {
  const seconds = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
    : `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

// Multi-select state. `multi` is a Set of tab ids the user has marked (via Shift/Cmd-click or Cmd-A)
// in addition to the main `selectedId`. The main process doesn't know about multi-select; it's a
// pure renderer concept that drives bulk commands (e.g. Close selected tabs) when the user acts.
const multi = new Set();

const favicons = new Map(); // tab id -> data: URL; icons arrive on their own, not with every state update
function renderTabs() {
  // Index existing DOM by role-prefixed key so group chips and tab divs don't collide.
  const existing = new Map();
  for (const el of tabsEl.children) {
    const k = el.dataset.id ? `tab:${el.dataset.id}` : el.dataset.groupId ? `grp:${el.dataset.groupId}` : null;
    if (k) existing.set(k, el);
  }
  const collapsedGroups = new Set((state.tabGroups || []).filter((g) => g.collapsed).map((g) => g.id));
  const emittedGroups = new Set();
  const nextChildren = [];

  const buildOrUpdateGroupChip = (grp) => {
    const key = `grp:${grp.id}`;
    let el = existing.get(key);
    if (!el) {
      el = document.createElement('div');
      el.className = 'group-chip';
      el.dataset.groupId = grp.id;
      el.innerHTML = '<span class="gc-dot"></span><span class="gc-name"></span><span class="gc-count"></span>';
    }
    existing.delete(key);
    const members = state.tabs.filter((t) => t.groupId === grp.id).length;
    el.querySelector('.gc-dot').style.background = grp.color;
    el.querySelector('.gc-name').textContent = grp.name;
    el.querySelector('.gc-count').textContent = grp.collapsed ? `+${members}` : '';
    el.style.setProperty('--group-color', grp.color);
    el.classList.toggle('collapsed', Boolean(grp.collapsed));
    return el;
  };

  const buildOrUpdateTab = (tab) => {
    const key = `tab:${tab.id}`;
    let el = existing.get(key);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tab';
      el.dataset.id = tab.id;
      el.setAttribute('role', 'tab');
      el.innerHTML = '<span class="pin-dot" hidden title="Pinned"></span><span class="slot"></span><img class="favicon" alt="" hidden><span class="spinner" hidden></span>'
        + '<span class="title"></span>'
        + '<span class="profile-tag" hidden></span>'
        + '<span class="order-chip" hidden title="Attached order"></span>'
        + '<span class="note-dot" hidden title="Has a note"></span><span class="timer" hidden></span>'
        + '<span class="load-bar" hidden></span>'
        + '<button class="close" aria-label="Close tab">×</button>';
    }
    existing.delete(key);
    el.querySelector('.slot').textContent = tab.slot;
    el.querySelector('.title').textContent = tab.title;
    const ptag = el.querySelector('.profile-tag');
    if (tab.profileName) { ptag.textContent = tab.profileName; ptag.hidden = false; }
    else ptag.hidden = true;
    const locked = Boolean(state.lockedAccounts?.[tab.profileId]);
    if (locked) ptag.textContent = `Locked · ${tab.profileName}`;
    ptag.classList.toggle('locked', locked);
    el.querySelector('.spinner').hidden = !tab.loading;
    el.querySelector('.load-bar').hidden = !tab.loading;
    el.querySelector('.note-dot').hidden = !tab.note;
    el.querySelector('.pin-dot').hidden = !tab.pinned;
    el.classList.toggle('pinned', Boolean(tab.pinned));
    el.classList.toggle('attention', Boolean(tab.attention));
    el.classList.toggle('in-group', Boolean(tab.groupId));
    const chip = el.querySelector('.order-chip');
    if (tab.orderId) { chip.textContent = `#${tab.orderId}`; chip.hidden = false; }
    else chip.hidden = true;
    const fav = el.querySelector('.favicon');
    const icon = favicons.get(tab.id);
    if (icon && !tab.loading) {
      if (fav.src !== icon) fav.src = icon;
      fav.hidden = false;
    } else fav.hidden = true;
    const timer = el.querySelector('.timer');
    timer.hidden = !tab.timerEndsAt && !tab.timerDone;
    timer.dataset.endsAt = tab.timerEndsAt ?? '';
    timer.textContent = tab.timerDone ? 'Check' : tab.timerEndsAt ? formatRemaining(tab.timerEndsAt) : '';
    // The native hover tooltip (title/url/proxy/profile) was cluttery and intrusive. Clear it so
    // nothing pops when hovering a tab. Users can still see the URL in the address bar and the
    // proxy/profile in the bottom status strip.
    el.title = '';
    el.removeAttribute('title');
    el.classList.toggle('has-error', Boolean(tab.error));
    el.classList.toggle('timer-done', tab.timerDone);
    // When the multi-set is active, the currently focused tab counts as part of the bulk target
    // too — give it the same multi-selected ring so the user sees "yes this one is included".
    el.classList.toggle('multi-selected', multi.has(tab.id) || (multi.size > 0 && tab.id === state.selectedId));
    if (tab.groupId) {
      const grp = (state.tabGroups || []).find((g) => g.id === tab.groupId);
      if (grp) el.style.setProperty('--group-color', grp.color);
    } else el.style.removeProperty('--group-color');
    if (tab.color) el.style.setProperty('--tab-color', tab.color);
    else el.style.removeProperty('--tab-color');
    el.setAttribute('aria-selected', String(tab.id === state.selectedId));
    return el;
  };

  state.tabs.forEach((tab) => {
    // First tab of a group → emit the chip before it. Then skip member rendering if collapsed.
    if (tab.groupId && !emittedGroups.has(tab.groupId)) {
      emittedGroups.add(tab.groupId);
      const grp = (state.tabGroups || []).find((g) => g.id === tab.groupId);
      if (grp) nextChildren.push(buildOrUpdateGroupChip(grp));
    }
    if (tab.groupId && collapsedGroups.has(tab.groupId)) return;
    nextChildren.push(buildOrUpdateTab(tab));
  });

  // Reconcile DOM to the computed order.
  for (let i = 0; i < nextChildren.length; i++) {
    const el = nextChildren[i];
    if (tabsEl.children[i] !== el) tabsEl.insertBefore(el, tabsEl.children[i] ?? null);
  }
  for (const el of existing.values()) {
    if (el.dataset.id) multi.delete(el.dataset.id);
    el.remove();
  }
  if (renderTabs.scrolledTo !== state.selectedId) {
    renderTabs.scrolledTo = state.selectedId;
    tabsEl.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function renderGroupBadge() {
  const badge = $('#group-badge');
  const active = activeGroupInfo();
  const show = (state.groups?.length ?? 0) > 1 || (Boolean(active) && active.key !== '');
  badge.hidden = !show;
  badge.classList.toggle('needs-choice', !active);
  $('.group-badge-name').textContent = active ? active.name : 'Choose group';
  browser.style.setProperty('--group-color', show && active ? active.color : 'transparent');
}

function renderToolbar() {
  renderGroupBadge();
  const tab = selectedTab();
  $('[data-cmd="back"]').disabled = !tab?.canGoBack;
  $('[data-cmd="forward"]').disabled = !tab?.canGoForward;
  const reload = $('#reload');
  reload.textContent = tab?.loading ? '×' : '↻';
  reload.classList.toggle('loading', Boolean(tab?.loading)); // its icon, in styles.css
  reload.title = tab?.loading ? 'Stop' : 'Reload (Ctrl/⌘ R)';
  for (const button of document.querySelectorAll('[data-cmd="burn"], [data-cmd="burnAll"]')) {
    button.disabled = !state.perTabProxies;
  }
  if (document.activeElement !== address) address.value = tab?.url ?? '';

  const toggle = $('#proxy-toggle');
  toggle.disabled = !state.perTabProxies;
  toggle.textContent = tab?.proxy ? `● ${tab.proxy}` : '○ Local IP';
  toggle.classList.toggle('direct', !tab?.proxy);
  toggle.title = state.perTabProxies
    ? `${tab?.proxy ? 'Switch this tab to your local IP' : 'Switch this tab to a proxy'} without losing its session (Ctrl/⌘ Shift P)`
    : 'Per-tab proxies need a proxy source and separate sessions';

  const region = $('#region');
  region.hidden = !state.perTabProxies || state.regions.length === 0;
  if ([...region.options].map((o) => o.value).join() !== state.regions.join()) {
    region.replaceChildren(...state.regions.map((code) => new Option(code.toUpperCase(), code)));
  }
  region.value = tab?.region ?? '';

  // Error strip disabled — the backend still tracks tab.error, but the inline red bar at the top
  // of the page area is suppressed because it clutters the browser view. Errors still appear via
  // the Recent messages popover (🕘 button on the status strip) and the per-tab `has-error`
  // outline on the strip entry, so the user still sees that something failed.
  $('#error-bar').hidden = true;

  // The 🧹 Clear button adapts to multi-select. When any extras are selected it switches to a
  // "Clear all selected" mode that wipes cookies on every selected tab; otherwise it keeps the
  // original "Clear this tab + new IP + home" behavior.
  const clearBtn = $('#clear-tab-btn');
  if (clearBtn) {
    const n = selectedTabIds().length;
    if (multi.size > 0 && n > 1) {
      clearBtn.textContent = `Clear ${n} tabs`;
      clearBtn.title = `Clear cookies on all ${n} selected tabs.`;
      clearBtn.dataset.mode = 'bulk';
    } else {
      clearBtn.textContent = 'Clear tab';
      clearBtn.title = "Clear this tab's cookies, cache and saved logins, give it a new IP from the pool, and reload";
      clearBtn.dataset.mode = 'single';
    }
  }
  const quickLoginBtn = $('#quick-login-btn');
  if (quickLoginBtn) {
    const ids = selectedTabIds();
    const withProfile = ids.filter((id) => state.tabs.find((t) => t.id === id)?.profileId);
    if (multi.size > 0 && ids.length > 1) {
      quickLoginBtn.textContent = `Quick login (${withProfile.length || ids.length})`;
      quickLoginBtn.disabled = withProfile.length === 0 && profiles.length === 0;
    } else {
      quickLoginBtn.textContent = 'Quick login';
      quickLoginBtn.disabled = !tab && profiles.length === 0;
    }
  }
}

// ---------- Tools panel ----------

function setPanelOpen(open) {
  panel.hidden = !open;
  $('#panel-toggle').setAttribute('aria-pressed', String(open));
  try {
    localStorage.setItem('panelOpen', open ? '1' : '');
  } catch {}
  reportInsets();
  if (open) renderPanel();
}

function renderSwatches() {
  const container = $('#swatches');
  const none = document.createElement('button');
  none.className = 'swatch none';
  none.textContent = '∅';
  none.title = 'No color';
  none.dataset.color = '';
  container.replaceChildren(none, ...palette.map(({ name, hex }) => {
    const button = document.createElement('button');
    button.className = 'swatch';
    button.title = name;
    button.dataset.color = hex;
    button.style.setProperty('--swatch', hex);
    return button;
  }));
  for (const button of container.children) button.setAttribute('role', 'radio');
}

function renderPanel() {
  const tab = selectedTab();
  // A hidden panel is rendered when it opens; skipping it keeps busy tabs from re-rendering it.
  if (!tab || panel.hidden) return;
  for (const swatch of $('#swatches').children) {
    swatch.setAttribute('aria-checked', String((swatch.dataset.color || null) === tab.color));
  }
  $('#timer-running').hidden = !tab.timerEndsAt;
  $('#timer-left').textContent = tab.timerEndsAt ? formatRemaining(tab.timerEndsAt) : '';
  renderProfilePanel(tab);
  if (noteEl.dataset.tabId !== tab.id) flushNote();
  if ((document.activeElement !== noteEl && !noteTimer) || noteEl.dataset.tabId !== tab.id) {
    noteEl.value = tab.note;
    noteEl.dataset.tabId = tab.id;
  }
  renderTabList();
}

// ---------- Tab list ----------
// Every tab as a row in the side panel, from what the window already knows about each tab: its account,
// address, title, note, timer and alerts. Nothing is read from a page.
const tabSite = (tab) => { try { return new URL(tab.url).host.replace(/^www\./, ''); } catch { return ''; } };
const tabNeedsLook = (tab) => Boolean(tab.attention || tab.timerDone || tab.error);
const NEVER = Number.MAX_SAFE_INTEGER;
const TAB_LIST_SORTS = {
  account: (a, b) => (a.profileName ?? '\uffff').localeCompare(b.profileName ?? '\uffff'),
  site: (a, b) => tabSite(a).localeCompare(tabSite(b)),
  timer: (a, b) => (a.timerEndsAt ?? NEVER) - (b.timerEndsAt ?? NEVER),
  look: (a, b) => tabNeedsLook(b) - tabNeedsLook(a),
};
let tabListHTML = null;
function renderTabList() {
  $('#tab-list-count').textContent = String(state.tabs.length);
  if (!$('#tab-list').open) return;
  const words = $('#tab-list-filter').value.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = state.tabs.filter((tab) => {
    const text = `${tab.slot} ${tab.profileName ?? ''} ${tab.url} ${tab.title} ${tab.note}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const order = TAB_LIST_SORTS[$('#tab-list-sort').value];
  if (order) shown.sort(order); // a stable sort: ties stay in tab order
  const html = shown.map((tab) => {
    const current = tab.id === state.selectedId;
    const flags = [
      tab.error ? '<span class="tl-flag bad">Failed</span>' : '',
      state.lockedAccounts?.[tab.profileId] ? '<span class="tl-flag bad">Locked</span>' : '',
      tab.timerDone ? '<span class="tl-flag bad">Check</span>' : tab.timerEndsAt ? `<span class="tl-flag tl-timer" data-ends-at="${tab.timerEndsAt}"></span>` : '',
      tab.attention ? '<span class="tl-flag hit">Reached</span>' : tab.watchPattern ? '<span class="tl-flag">Watching</span>' : '',
    ].join('');
    return `<li><button type="button" class="tl-row" data-id="${escapeHTML(tab.id)}" data-color="${escapeHTML(tab.color ?? '')}"${current ? ' aria-current="true"' : ''}>`
      + `<span class="tl-slot">${tab.slot}</span>`
      + `<span class="tl-text"><strong>${escapeHTML(tab.profileName ?? 'No profile')}</strong> <span class="tl-site">${escapeHTML(tabSite(tab))}</span>`
      + `<small>${escapeHTML(tab.note ? `${tab.title} · ${tab.note}` : tab.title)}</small></span>${flags}</button></li>`;
  }).join('') || '<li class="hint">No tab matches.</li>';
  // Rewritten only when a row changed, so a row keeps the keyboard focus while pages load.
  if (html === tabListHTML) return;
  tabListHTML = html;
  const rows = $('#tab-list-rows');
  const focused = document.activeElement?.closest('#tab-list-rows .tl-row')?.dataset.id;
  rows.innerHTML = html;
  if (focused) rows.querySelector(`.tl-row[data-id="${CSS.escape(focused)}"]`)?.focus();
  // The page's own rules forbid style attributes in HTML, so each row's colour is set from here.
  for (const row of rows.querySelectorAll('.tl-row')) if (row.dataset.color) row.style.setProperty('--tl-color', row.dataset.color);
  tickTabList();
}
function tickTabList() {
  for (const timer of document.querySelectorAll('#tab-list-rows .tl-timer')) timer.textContent = formatRemaining(Number(timer.dataset.endsAt));
}
$('#tab-list').open = (() => { try { return localStorage.getItem('tabListOpen') === '1'; } catch { return false; } })();
$('#tab-list').addEventListener('toggle', () => {
  try { localStorage.setItem('tabListOpen', $('#tab-list').open ? '1' : ''); } catch {}
  renderTabList();
});
$('#tab-list-filter').addEventListener('input', renderTabList);
$('#tab-list-sort').addEventListener('change', renderTabList);
$('#tab-list-rows').addEventListener('click', (event) => {
  const row = event.target.closest('.tl-row');
  if (row) command('selectTab', row.dataset.id);
});
$('#tab-list-rows').addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.tl-row');
  if (!row) return;
  event.preventDefault();
  command('tabMenu', row.dataset.id);
});

function renderSnippets() {
  const list = $('#snippets');
  list.replaceChildren(...snippets.map((snippet) => {
    const item = document.createElement('li');
    const label = document.createElement('div');
    label.className = 'label';
    const name = document.createElement('strong');
    name.textContent = snippet.label;
    const value = document.createElement('span');
    value.textContent = snippet.secret ? '••••••' : snippet.value;
    label.append(name, value);
    item.append(label);
    const buttons = editingSnippets
      ? [['Remove', 'remove']]
      : [['Insert', 'insert'], ['Copy', 'copy']];
    for (const [text, action] of buttons) {
      const button = document.createElement('button');
      button.textContent = text;
      button.className = action;
      button.dataset.action = action;
      button.dataset.id = snippet.id;
      item.append(button);
    }
    return item;
  }));
  $('#snippet-form').hidden = !editingSnippets;
  $('#snippet-edit').textContent = editingSnippets ? 'Done' : 'Edit';
}

$('#panel-toggle').addEventListener('click', () => setPanelOpen(panel.hidden));

// Kebab-menu: toggles under the toolbar; closes when a button inside it is clicked, or on outside click.
// ⋯ is a native menu: anything drawn in this window under the toolbar would sit behind the page.
$('#more-menu-btn').addEventListener('click', () => command('moreMenu'));
window.fleet.onTogglePanel((section) => {
  if (section === 'profiles' || section === 'pick-profile') {
    setPanelOpen(true);
    togglePicker(true);
  } else {
    setPanelOpen(panel.hidden);
  }
});

$('#swatches').addEventListener('click', (event) => {
  const swatch = event.target.closest('.swatch');
  if (swatch) command('setColor', state.selectedId, swatch.dataset.color || null);
});

$('#timer-presets').addEventListener('click', (event) => {
  const minutes = event.target.dataset?.minutes;
  if (minutes) command('setTimer', state.selectedId, Number(minutes));
});
$('#timer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const minutes = Number($('#timer-minutes').value);
  if (minutes > 0) command('setTimer', state.selectedId, minutes);
  $('#timer-minutes').value = '';
});
$('#timer-clear').addEventListener('click', () => command('setTimer', state.selectedId, 0));

// Notes save shortly after typing stops; until then renderPanel must not overwrite the textarea.
let noteTimer = null;
function flushNote() {
  if (!noteTimer) return;
  clearTimeout(noteTimer);
  noteTimer = null;
  command('setNote', noteEl.dataset.tabId, noteEl.value);
}
noteEl.addEventListener('input', () => {
  clearTimeout(noteTimer);
  noteTimer = setTimeout(flushNote, 300);
});
noteEl.addEventListener('blur', flushNote);
// Cmd/Ctrl + Shift + T inside the note inserts the current time, so a rep can mark events as they
// happen ("22:04 joined queue", "22:11 reached checkout") without reaching for the mouse.
noteEl.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.key !== ';') return;
  event.preventDefault();
  const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const start = noteEl.selectionStart ?? noteEl.value.length;
  const end = noteEl.selectionEnd ?? noteEl.value.length;
  const insert = (noteEl.value.slice(0, start).endsWith('\n') || start === 0 ? '' : '\n') + stamp + ' ';
  noteEl.setRangeText(insert, start, end, 'end');
  noteEl.dispatchEvent(new Event('input', { bubbles: true }));
});
$('#note-copy').addEventListener('click', (event) => { command('copy', undefined, noteEl.value); flashButton(event.currentTarget); });
$('#note-insert').addEventListener('click', (event) => { command('insertText', state.selectedId, noteEl.value); flashButton(event.currentTarget, '✓ Inserted'); });

$('#snippet-edit').addEventListener('click', () => {
  editingSnippets = !editingSnippets;
  renderSnippets();
});
$('#snippets').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const snippet = snippets.find((s) => s.id === button.dataset.id);
  if (!snippet) return;
  if (button.dataset.action === 'insert') command('insertText', state.selectedId, snippet.value);
  if (button.dataset.action === 'copy') command('copy', undefined, snippet.value);
  if (button.dataset.action === 'remove') {
    snippets = snippets.filter((s) => s !== snippet);
    await window.fleet.saveSnippets(snippets);
    renderSnippets();
  }
});
$('#snippet-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const fields = event.target.elements;
  snippets.push({
    id: crypto.randomUUID(),
    label: fields.label.value.trim(),
    value: fields.value.value,
    secret: fields.secret.checked,
  });
  await window.fleet.saveSnippets(snippets);
  event.target.reset();
  renderSnippets();
});

// ---------- Profiles ----------

function flashButton(button, text = '✓', ms = 1100) {
  if (!button) return;
  if (!button.dataset.origLabel) button.dataset.origLabel = button.textContent;
  clearTimeout(button._flashTimer);
  button.textContent = text;
  button.classList.add('flash-ok');
  button._flashTimer = setTimeout(() => {
    button.textContent = button.dataset.origLabel;
    button.classList.remove('flash-ok');
    delete button.dataset.origLabel;
  }, ms);
}

function showNotice(text, timeout) {
  const notice = $('#notice');
  if (!notice) return;
  const clean = typeof text === 'string' ? text.trim() : '';
  if (!clean) {
    notice.hidden = true;
    notice.textContent = '';
    delete notice.dataset.tone;
    return;
  }
  const multiline = clean.includes('\n');
  notice.textContent = multiline ? clean.split('\n').filter(Boolean).join(' · ') : clean;
  notice.title = clean;
  if (/\b(fail|failed|error|cannot|can't|couldn't|invalid|rejected|expired|missing)\b/i.test(clean)) notice.dataset.tone = 'error';
  else if (/\b(filled|copied|saved|imported|exported|signed in|completed|passed|connected)\b/i.test(clean)) notice.dataset.tone = 'ok';
  else delete notice.dataset.tone;
  notice.hidden = false;
  clearTimeout(showNotice.timer);
  const ms = timeout ?? (multiline ? 15000 : notice.dataset.tone === 'error' ? 7000 : 4000);
  showNotice.timer = setTimeout(() => {
    notice.hidden = true;
    delete notice.dataset.tone;
  }, ms);
}

function describeImport(result) {
  if (!result) return '';
  const lines = [`Imported ${result.imported} profile(s); ${result.total} saved.`];
  if (result.sheets?.length) lines.push(...result.sheets);
  if (result.notes?.length) lines.push(...result.notes);
  if (result.recognised?.length) lines.push(`Recognised columns: ${result.recognised.join('; ')}`);
  if (result.ignored?.length) lines.push(`Ignored columns (unrecognised): ${result.ignored.join(', ')}`);
  const fixes = (result.errors ?? []).filter((e) => /Fixed automatically/.test(e));
  const problems = (result.errors ?? []).filter((e) => !fixes.includes(e));
  if (fixes.length) lines.push(...fixes);
  if (problems.length) lines.push(`Problems (${problems.length}): ${problems.slice(0, 3).join(' · ')}`);
  return lines.join('\n');
}

async function refreshProfiles() {
  profiles = await window.fleet.listProfiles();
  for (const id of [...checkedProfiles]) if (!profiles.some((p) => p.id === id)) checkedProfiles.delete(id);
  render();
  // Keep the bulk-assign checklist current when a profile is imported/deleted while it's open.
  if ($('#profile-section')?.dataset.mode === 'bulk') renderBulkList();
}

// A small palette for auto-generated profile avatars. Chosen for decent contrast against light + dark surfaces.
const AVATAR_COLORS = [
  '#e03131', '#d9480f', '#f08c00', '#2f9e44', '#0ca678', '#1098ad',
  '#1c7ed6', '#4263eb', '#7048e8', '#ae3ec9', '#c2255c', '#495057',
];

/** Returns a stable { color, initials } for the profile — explicit tabColor wins, else hash the name. */
function avatarForProfile(p) {
  const initials = (p.profile || p.name || '?').split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
  if (p.tabColor && /^#[0-9a-f]{3,8}$/i.test(p.tabColor)) return { color: p.tabColor, initials };
  let hash = 0;
  for (const ch of String(p.id ?? p.profile ?? '')) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  return { color: AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length], initials };
}

/** Builds an avatar <span class="avatar"> for a profile. */
function profileAvatar(profile) {
  const { color, initials } = avatarForProfile(profile);
  const el = document.createElement('span');
  el.className = 'avatar';
  el.textContent = initials;
  el.style.setProperty('--avatar', color);
  return el;
}

// Jancy-style search: free text across profile/name/email/group/site/buyer/notes, plus operators
// group:X, site:X, has:password|proxy|resolver|card, and the bare word "favorite" / "fav".
function searchProfiles(query) {
  const tokens = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return profiles;
  const terms = [];
  const requires = [];
  for (const token of tokens) {
    const colon = token.indexOf(':');
    const key = colon === -1 ? null : token.slice(0, colon);
    const value = colon === -1 ? token : token.slice(colon + 1);
    if (!key) {
      if (token === 'favorite' || token === 'fav' || token === 'starred') requires.push((p) => p.favorite);
      else terms.push(token);
      continue;
    }
    if (key === 'group') requires.push((p) => (p.group ?? '').toLowerCase().includes(value));
    else if (key === 'site') requires.push((p) => (p.site ?? '').toLowerCase().includes(value)
      || (p.resolvers ?? []).some((c) => c.site.toLowerCase().includes(value)));
    else if (key === 'has') {
      if (value === 'password') requires.push((p) => p.hasPassword || p.hasPasswordUrl);
      else if (value === 'resolver') requires.push((p) => (p.resolvers ?? []).length > 0);
      else if (value === 'card') requires.push((p) => (p.cards ?? []).length > 0);
    } else terms.push(token);
  }
  return profiles.filter((p) => {
    const haystack = `${p.profile} ${p.name} ${p.email} ${p.group ?? ''} ${p.site ?? ''} ${p.buyer ?? ''} ${p.notes ?? ''}`.toLowerCase();
    return terms.every((term) => haystack.includes(term)) && requires.every((check) => check(p));
  });
}

/** One-time OTP codes fetched for each profile, shown in the details view until the next fetch. */
const otpCodes = new Map();
// profileId -> { tabId, url, at }: where/when a shown OTP was fetched, so it's dropped once used
// (its tab navigates away) or expires — a stale code must never linger for the user to re-copy.
const otpCodeOrigin = new Map();
const OTP_TTL_MS = 150000; // OTPs are short-lived; drop a shown one after 2.5 min regardless

function hasOtpSource(profile) {
  const hasResolver = (profile.resolvers ?? []).some((col) =>
    col.entries.some((e) => ['smscode', 'emailcode', 'othercode'].includes(e.field)));
  return Boolean(profile.hasOtpUrl || profile.hasTextChestKey || hasResolver);
}

function hasPasswordSource(profile) {
  return Boolean(profile.hasPassword || profile.hasPasswordUrl
    || (profile.resolvers ?? []).some((col) => col.entries.some((e) => e.field === 'password')));
}

function iconButton(text, action, title, data = {}) {
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'pd-btn', textContent: text, title });
  button.dataset.action = action;
  Object.assign(button.dataset, data);
  // A glyph like ⧉ or × gives a screen reader no readable name, so fall back to the title: it then
  // announces "Copy Password" instead of the symbol. Buttons whose text is real words keep it.
  if (title && !/[a-z0-9]/i.test(text)) button.setAttribute('aria-label', title);
  return button;
}

/**
 * A read-only "Label [value] ⧉" row. `copy` is either a plain value copied in the window, or
 * { secret: 'field' } — copied by the main process so the secret never reaches the window.
 */
function detailRow(label, value, { copy = value, masked = false, extra = [] } = {}) {
  const row = document.createElement('div');
  row.className = 'pd-row';
  const name = Object.assign(document.createElement('span'), { className: 'pd-label', textContent: label });
  const field = Object.assign(document.createElement('input'), {
    type: masked ? 'password' : 'text', readOnly: true, value: value ?? '', tabIndex: -1, title: masked ? '' : value ?? '',
  });
  field.className = 'pd-value';
  field.setAttribute('aria-label', label); // the pd-label span isn't programmatically tied to the field
  const buttons = document.createElement('span');
  buttons.className = 'pd-buttons';
  if (copy && typeof copy === 'object') buttons.append(iconButton('⧉', 'copy-secret', `Copy ${label}`, { field: copy.secret, label }));
  else if (copy) buttons.append(iconButton('⧉', 'copy', `Copy ${label}`, { value: copy, label }));
  buttons.append(...extra);
  row.append(name, field, buttons);
  return row;
}

function detailHeading(text) {
  return Object.assign(document.createElement('h4'), { className: 'pd-heading', textContent: text });
}

/** Renders the Jancy-style detail list for the profile on the current tab. */
function renderProfileDetails(profile, tab) {
  const details = $('#profile-details');
  const empty = $('#profile-empty');
  // Rebuild only when something shown here changed, not on every page event.
  const key = JSON.stringify([profile, tab.slot, tab.proxyParts, tab.proxyKind, tab.timezone, tab.pageZone, otpCodes.get(profile?.id), profile ? 0 : profiles.length]);
  if (details.dataset.key === key) return;
  details.dataset.key = key;
  details.hidden = !profile;
  empty.hidden = Boolean(profile);
  if (!profile) {
    empty.replaceChildren(
      Object.assign(document.createElement('strong'), {
        textContent: profiles.length ? `No profile on tab ${tab.slot}` : 'No profiles yet',
      }),
      Object.assign(document.createElement('span'), {
        textContent: profiles.length ? 'Pick one from the Profile menu above.' : 'Import a CSV or create a profile to get started.',
      }),
    );
    if (!profiles.length) {
      const actions = document.createElement('div');
      actions.className = 'inline';
      actions.append(iconButton('Import CSV', 'import'), iconButton('New profile', 'new'));
      for (const b of actions.children) b.className = '';
      empty.append(actions);
    }
    return;
  }

  // Header: avatar, profile name + email, ⋮ menu.
  const head = document.createElement('div');
  head.className = 'pd-head';
  const title = document.createElement('div');
  title.className = 'pd-title';
  title.append(
    Object.assign(document.createElement('strong'), { textContent: `${profile.favorite ? '★ ' : ''}${profile.profile}` }),
    Object.assign(document.createElement('span'), { textContent: [state.groups?.length > 1 ? groupNameOf(groupOf(profile)) : '', profile.email, profile.site].filter(Boolean).join(' · ') }),
  );
  const more = iconButton('⋮', 'menu', 'More actions');
  head.append(profileAvatar(profile), title, more);

  // Primary actions.
  const actions = document.createElement('div');
  actions.className = 'pd-actions';
  // One fill button: fills the form AND clicks the page's Continue/Save/Login button. Fill-only
  // (review before submitting) stays on the Ctrl/⌘ Shift F shortcut.
  const fill = Object.assign(iconButton('Autofill', 'autofill-submit', "Fill the form and click the page's Continue/Save/Login button (Ctrl/⌘ Shift Enter). Ctrl/⌘ Shift F fills without submitting."), { id: 'autofill', className: 'primary-soft' });
  actions.append(fill);
  if (profile.cards.length > 1) {
    const select = document.createElement('select');
    select.id = 'autofill-card';
    select.setAttribute('aria-label', 'Card to fill');
    select.append(...profile.cards.map((card, i) => new Option(card.last4 ? `Card •••• ${card.last4}` : `Saved card ${i + 1} (CVV only)`, i)));
    const previous = details.querySelector('#autofill-card');
    if (previous && details.dataset.profileId === profile.id) select.value = previous.value;
    actions.append(select);
  }

  // Details.
  const rows = [
    ['Name', profile.name],
    ['Street', profile.address1],
    ['Street 2', profile.address2],
    ['City', profile.city],
    ['State', profile.state],
    ['Zip', profile.zip],
    ['Country', profile.country],
    ['Phone', profile.phone],
    ['SMS Number', profile.smsNumber],
    ['Email', profile.email],
  ].filter(([, value]) => value).map(([label, value]) => detailRow(label, value));
  if (hasPasswordSource(profile)) {
    rows.push(detailRow('Password', '••••••••', { copy: { secret: 'password' }, masked: true }));
  }
  if (hasOtpSource(profile)) {
    const code = otpCodes.get(profile.id) ?? '';
    rows.push(detailRow('OTP Code', code, {
      copy: code,
      extra: [iconButton('↻', 'fetch-otp', 'Watch for the code and fill it into the page automatically when it arrives (also copies it)')],
    }));
  } else {
    // Always shown: a missing row looked like the feature had gone.
    rows.push(detailRow('OTP Code', 'Not set up: add an SMS Number here and a TextChest key in Settings', { copy: '' }));
  }
  if (profile.dob) rows.push(detailRow('Birthday', profile.dob));
  if (profile.buyer) rows.push(detailRow('Buyer', profile.buyer));
  profile.cards.forEach((card, i) => {
    const n = profile.cards.length > 1 ? ` ${i + 1}` : '';
    rows.push(detailRow(`Card${n}`, card.last4 ? `•••• ${card.last4}` : 'Saved on the account', { copy: card.hasNumber ? { secret: `card.${i}.number` } : '', masked: true }));
    if (card.expMonth) {
      // Expiry is masked like card number and CVV; the copy button pulls the real value via the
      // encrypted-clipboard path, so pasting outside TabSolo shows gibberish.
      rows.push(detailRow(`Expiry${n}`, '••/••', { copy: { secret: `card.${i}.expiry` }, masked: true }));
    }
    rows.push(card.hasCvv
      ? detailRow(`CVV${n}`, '•••', { copy: { secret: `card.${i}.cvv` }, masked: true })
      : detailRow(`CVV${n}`, 'Not saved', { copy: '' }));
  });

  details.replaceChildren(head, actions, detailHeading('Details'), ...rows);

  if (profile.notes) {
    details.append(detailHeading('Notes'), Object.assign(document.createElement('p'), { className: 'pd-notes', textContent: profile.notes }));
  }

  // The proxy this account is using right now: its pinned start-screen pool proxy, or the local IP.
  const proxy = tab.proxyParts;
  const source = { pinned: 'Pinned from the start-screen pool', direct: 'Local IP' }[tab.proxyKind];
  const heading = detailHeading('Proxy');
  if (source) {
    heading.append(Object.assign(document.createElement('span'), {
      className: `pd-proxy-tag${tab.proxyKind === 'direct' ? '' : ' stable'}`,
      textContent: source,
      title: tab.proxyKind === 'direct' ? '' : 'Kept for this account across restarts, so it keeps a stable IP.',
    }));
  }
  details.append(heading);
  if (proxy) {
    details.append(detailRow('Host', proxy.host), detailRow('Port', String(proxy.port)));
    if (proxy.username) details.append(detailRow('Username', proxy.username));
    if (proxy.hasPassword) details.append(detailRow('Password', '••••••••', { copy: { secret: 'proxyPassword' }, masked: true }));
    if (tab.timezone) {
      details.append(detailRow('Timezone', tab.timezone, { copy: '' }));
      if (tab.pageZone !== tab.timezone) {
        details.append(Object.assign(document.createElement('p'), {
          className: 'pd-notes pd-warning',
          textContent: tab.pageZone
            ? `⚠ This proxy is in ${tab.timezone}, but this tab's clock is ${tab.pageZone}. Reload the tab.`
            : `⚠ This proxy is in ${tab.timezone}, but this tab is still using this computer's clock. Turn on "Match each tab's clock to its proxy" in Settings.`,
        }));
      }
    }
  } else {
    details.append(Object.assign(document.createElement('p'), { className: 'pd-notes', textContent: 'Local IP — no proxy on this tab.' }));
  }
  details.dataset.profileId = profile.id;
}

function renderProfilePanel(tab) {
  const tabProfile = profiles.find((p) => p.id === tab.profileId) ?? null;
  renderProfileDetails(tabProfile, tab);

  const label = $('.picker-label');
  label.textContent = tabProfile ? tabProfile.profile : 'Profile';
  label.classList.toggle('placeholder', !tabProfile);

  if (!$('#profile-picker-menu').hidden) renderPickerList(tab);
  $('#profile-delete-all').disabled = profiles.length === 0;
  $('#profile-bulk-open').disabled = profiles.length === 0;
}

/** The picker's profile list; built only while the picker is open. */
// ---------- Groups ----------

// The browser works in one group of accounts at a time (state.activeGroup); only its accounts are
// offered anywhere. Changing it happens only through the group dialog, which asks twice.
const groupOf = (p) => p?.group ?? '';
const activeGroupInfo = () => state.groups?.find((g) => g.key === state.activeGroup) ?? null;
const groupNameOf = (key) => state.groups?.find((g) => g.key === key)?.name ?? (key || 'Ungrouped');
const activeProfiles = () => (state.activeGroup === null ? [] : profiles.filter((p) => groupOf(p) === state.activeGroup));

const lockedOn = (id) => new Date(state.lockedAccounts[id].at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** The red bar over a tab whose account is marked as locked. */
function renderLockedBar() {
  const tab = selectedTab();
  const locked = Boolean(state.lockedAccounts?.[tab?.profileId]);
  $('#locked-bar').hidden = !locked;
  if (locked) $('#locked-text').textContent = `${tab.profileName} is locked${state.lockedAccounts[tab.profileId].reason ? `: the site asks for an ${state.lockedAccounts[tab.profileId].reason}` : ' or banned'} (${lockedOn(tab.profileId)}). Don't buy with this account.`;
}
$('#locked-next').addEventListener('click', () => command('newTab'));
$('#locked-clear').addEventListener('click', () => command('lockAccount', undefined, { profileId: selectedTab()?.profileId, locked: false }));

const ACCOUNT_KINDS = ['this', 'free', 'open', 'locked'];
const ACCOUNT_HEADINGS = { this: 'This tab', free: 'Free', open: 'Open in other tabs', locked: 'Locked' };
/** Whether an account is free, and if not, where it is: said the same way in every list of accounts. */
function accountStatus(id, tab = selectedTab()) {
  const slots = state.tabs.filter((t) => t.profileId === id).map((t) => t.slot);
  const where = slots.length ? `Open in tab${slots.length === 1 ? '' : 's'} ${slots.join(', ')}` : '';
  const lock = state.lockedAccounts?.[id];
  if (lock) return { kind: 'locked', slots, short: 'Locked', text: [`Locked since ${lockedOn(id)}${lock.reason ? ` (${lock.reason})` : ''}`, where].filter(Boolean).join(' · ') };
  if (tab?.profileId === id) return { kind: 'this', slots, short: 'This tab', text: where };
  if (slots.length) return { kind: 'open', slots, short: slots.length === 1 ? `Tab ${slots[0]}` : `${slots.length} tabs`, text: where };
  return { kind: 'free', slots, short: 'Free', text: 'Free: not open in any tab' };
}

function renderPickerList(tab = selectedTab()) {
  if (!tab) return;
  // The list is about to be rebuilt, so the keyboard cursor resets.
  $('#profile-search').removeAttribute('aria-activedescendant');
  const active = activeGroupInfo();
  const head = $('#picker-group-head');
  head.hidden = !state.groups?.length || (state.groups.length < 2 && Boolean(active));
  if (active) {
    head.style.setProperty('--group-color', active.color);
    $('.picker-group-name').textContent = `${active.name} · ${active.count} account${active.count === 1 ? '' : 's'}`;
  }
  if (!active && profiles.length > 0) {
    $('.picker-group-name').textContent = 'No group chosen';
    const choose = Object.assign(document.createElement('li'), { className: 'hint group-needed' });
    choose.append(
      Object.assign(document.createElement('span'), { textContent: 'Choose the group of accounts you are working in.' }),
      Object.assign(document.createElement('button'), { type: 'button', className: 'primary-soft', textContent: 'Choose group…', id: 'picker-choose-group' }),
    );
    $('#profile-results').replaceChildren(choose);
    return;
  }
  const allMatches = searchProfiles($('#profile-search').value).filter((p) => groupOf(p) === state.activeGroup);
  // Free accounts first, each kind under its own heading.
  const statusOf = new Map(allMatches.map((p) => [p.id, accountStatus(p.id, tab)]));
  const kindOf = (p) => statusOf.get(p.id).kind;
  allMatches.sort((a, b) => ACCOUNT_KINDS.indexOf(kindOf(a)) - ACCOUNT_KINDS.indexOf(kindOf(b)));
  const matches = allMatches.slice(0, 200);
  let section = null;
  $('#profile-results').replaceChildren(...matches.flatMap((p) => {
    const status = statusOf.get(p.id);
    const item = document.createElement('li');
    item.dataset.id = p.id;
    item.id = `po-${p.id}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(p.id === tab.profileId));
    item.classList.toggle('active', p.id === tab.profileId);
    item.classList.toggle('in-use', status.slots.length > 0);
    const text = document.createElement('div');
    text.className = 'label';
    const name = Object.assign(document.createElement('strong'), { textContent: `${p.favorite ? '★ ' : ''}${p.profile}` });
    // Account-health dot: green=signed in, red=signed out, grey=unknown. Populated by the
    // Profiles → Check All Account Logins action; results live in accountHealthByProfile.
    const health = accountHealthByProfile.get(p.id);
    if (health) {
      const dot = document.createElement('span');
      dot.className = `health-dot health-${health.status}`;
      dot.title = `Health: ${health.status} — ${health.reason || 'click Check All to refresh'}`;
      // Status is shown by colour (green/red/grey); give it a text alternative so it's not colour-only.
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', `Login status: ${health.status}`);
      name.prepend(dot);
    }
    text.append(name, Object.assign(document.createElement('span'), { textContent: p.email ?? '' }));
    item.append(profileAvatar(p), text, Object.assign(document.createElement('span'), {
      className: `account-status s-${status.kind}`, textContent: status.short, title: status.text,
    }));
    if (status.kind === section) return item;
    section = status.kind;
    const heading = Object.assign(document.createElement('li'), {
      className: 'status-head', textContent: `${ACCOUNT_HEADINGS[section]}${section === 'this' ? '' : ` (${allMatches.filter((m) => kindOf(m) === section).length})`}`,
    });
    heading.setAttribute('role', 'presentation');
    return [heading, item];
  }));
  if (matches.length === 0) {
    $('#profile-results').replaceChildren(Object.assign(document.createElement('li'), {
      className: 'hint',
      textContent: profiles.length ? `No accounts in ${active?.name ?? 'this group'} match.` : 'No profiles yet. Use ⋯ → Import CSV.',
    }));
  } else if (allMatches.length > matches.length) {
    // The list is capped at 200; tell the user the rest are reachable by searching.
    $('#profile-results').append(Object.assign(document.createElement('li'), {
      className: 'hint',
      textContent: `+${allMatches.length - matches.length} more — type to narrow the list.`,
    }));
  }
}

$('#profile-search').addEventListener('input', () => renderPickerList());
window.fleet.onNotice((text) => showNotice(text));
$('#picker-group-head').addEventListener('click', (event) => {
  if (event.target.id !== 'picker-change-group') return;
  event.stopPropagation();
  togglePicker(false);
  openGroupDialog();
});
$('#profile-results').addEventListener('click', (event) => {
  if (event.target.id !== 'picker-choose-group') return;
  event.stopPropagation();
  togglePicker(false);
  openGroupDialog();
}, true);

const profileMenu = $('#profile-menu');
function openProfileMenu(profile, anchor) {
  const rect = anchor.getBoundingClientRect();
  profileMenu.replaceChildren(
    ...(profile.url ? [menuButton('Open homepage on this tab', 'open-url')] : []),
    menuButton('Edit', 'edit'),
    menuButton(profile.favorite ? 'Remove from favorites' : 'Add to favorites', 'favorite'),
    menuButton(state.lockedAccounts?.[profile.id] ? 'Not locked any more' : 'Mark as locked or banned', 'lock'),
    menuButton('Duplicate as new profile', 'duplicate'),
    ...(profile.id === selectedTab()?.profileId ? [menuButton('Check connections', 'check')] : []),
    menuButton('Clear cookies', 'clear-cookies'),
    menuButton('Delete', 'delete', true),
  );
  profileMenu.dataset.id = profile.id;
  profileMenu.hidden = false;
  profileMenu.style.top = `${rect.bottom + 2}px`;
  // Panel is now on the left; align the menu's right edge to the button so it stays inside the panel.
  profileMenu.style.left = `${Math.max(8, rect.right - 200)}px`;
  profileMenu.style.right = '';
}
function menuButton(label, action, danger = false) {
  const button = Object.assign(document.createElement('button'), { textContent: label });
  button.dataset.action = action;
  button.className = danger ? 'danger' : '';
  return button;
}
function closeProfileMenu() { profileMenu.hidden = true; }
document.addEventListener('click', (event) => {
  if (!profileMenu.hidden && !event.target.closest('#profile-menu') && event.target.dataset.action !== 'menu') closeProfileMenu();
});

$('#profile-results').addEventListener('click', (event) => {
  const item = event.target.closest('li[data-id]');
  const profile = item && profiles.find((p) => p.id === item.dataset.id);
  if (!profile) return;
  if (pendingSearch) {
    const event = pendingSearch;
    togglePicker(false);
    runEventSearch(event, profile);
    return;
  }
  togglePicker(false);
  // An account that is already open is shown, not loaded again: a repeated click must not restart its page.
  const open = selectedTab()?.profileId === profile.id ? selectedTab() : state.tabs.find((t) => t.profileId === profile.id);
  if (open) {
    if (open.id !== state.selectedId) command('selectTab', open.id);
    showNotice(`${profile.profile} is already open in ${open.id === state.selectedId ? 'this tab' : `tab ${open.slot}`}.`);
    return;
  }
  command('setProfile', state.selectedId, { profileId: profile.id, url: profile.url || null });
});
$('#profile-results').addEventListener('contextmenu', (event) => {
  const item = event.target.closest('li[data-id]');
  if (!item) return;
  event.preventDefault();
  const profile = profiles.find((p) => p.id === item.dataset.id);
  if (profile) openProfileMenu(profile, item);
});
profileMenu.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const profile = profiles.find((p) => p.id === profileMenu.dataset.id);
  if (!profile) return closeProfileMenu();
  closeProfileMenu();
  const action = button.dataset.action;
  if (action === 'edit') openEditor(profile);
  else if (action === 'check') runCheckConnections();
  else if (action === 'lock') command('lockAccount', undefined, { profileId: profile.id, locked: !state.lockedAccounts?.[profile.id] });
  else if (action === 'favorite') {
    const result = await window.fleet.saveProfile({ id: profile.id, favorite: !profile.favorite });
    if (result.errors?.length) showNotice(result.errors.join(' '));
  } else if (action === 'open-url' && profile.url) {
    command('setProfile', state.selectedId, { profileId: profile.id, url: profile.url });
  } else if (action === 'clear-cookies' && await ask({ title: `Clear ${profile.profile}'s cookies?`, text: 'It will be signed out of every site, in all its tabs.', yes: 'Clear cookies', danger: true })) {
    if (selectedTab()?.profileId !== profile.id) command('setProfile', state.selectedId, profile.id);
    command('clearProfileCookies', state.selectedId);
  } else if (action === 'duplicate') {
    await window.fleet.saveProfile({
      profile: `${profile.profile} copy`, site: profile.site, group: profile.group, name: profile.name,
      email: profile.email, phone: profile.phone, smsNumber: profile.smsNumber,
      address1: profile.address1, address2: profile.address2, city: profile.city, state: profile.state,
      zip: profile.zip, country: profile.country, url: profile.url, favorite: profile.favorite, notes: profile.notes,
    });
    // Secrets (password, cards, resolvers, OTP keys) can't be read in the renderer, so the copy has
    // none — say so rather than letting the user think it can log in.
    showNotice(`Duplicated ${profile.profile}. Re-enter its password, cards and OTP keys — secrets aren't copied.`);
  } else if (action === 'delete' && await ask({ title: `Delete ${profile.profile}?`, text: 'Its saved logins and site data are deleted too. This cannot be undone.', yes: 'Delete', danger: true })) {
    await window.fleet.deleteProfiles([profile.id]);
    showNotice(`Deleted ${profile.profile}.`);
  }
});

// Jancy-compatible shortcuts.
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === 'KeyP') {
    event.preventDefault();
    setPanelOpen(true);
    togglePicker(true);
  }
  // Ctrl/Cmd + Shift + Enter — one-shot Fill & next (autofill the form, click the primary button).
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === 'Enter') {
    event.preventDefault();
    if (selectedTab()?.profileId) runFillNext();
  }
  if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && /^[1-9]$/.test(event.key) && !event.target.matches('input, textarea, [contenteditable]')) {
    const n = Number(event.key);
    const target = n === 9 ? state.tabs[state.tabs.length - 1] : state.tabs[n - 1];
    if (target) {
      event.preventDefault();
      command('selectTab', target.id);
      return;
    }
  }
  // "?" (Shift+/) opens the shortcuts cheat sheet. Ignore when typing in an input.
  if (event.key === '?' && !event.target.matches('input, textarea, [contenteditable]')) {
    event.preventDefault();
    setModal('#shortcuts-sheet', true);
  }
  if (event.key === 'Escape') {
    // Mid-rebind, Esc cancels the key capture (handled on the shortcuts list), not the whole sheet.
    if (capturing) return;
    const open = MODALS.find((selector) => !$(selector).hidden);
    if (open) {
      event.preventDefault();
      setModal(open, false);
    } else {
      // No modal open: Esc also backs out of the profile editor / sheet-import / bulk-assign panels,
      // which are the expected cancel key for those forms.
      const mode = $('#profile-section')?.dataset.mode;
      if (mode === 'editor') { event.preventDefault(); closeEditor(); }
      else if (mode === 'sheet') { event.preventDefault(); closeSheetForm(); }
      else if (mode === 'bulk') { event.preventDefault(); closeBulkAssign(); }
    }
  }
});
// ---------- Dialogs ----------

// Tab pages are drawn above this window's UI, so main hides the page while any dialog is open.
const MODALS = ['#confirm-order-sheet', '#shortcuts-sheet', '#settings-sheet', '#orders-sheet', '#group-sheet', '#seat-test-sheet', '#palette', '#playbooks-sheet', '#recording-review-sheet'];
let modalOpener = null;
function setModal(selector, open) {
  const el = $(selector);
  if (open && el.hidden) modalOpener = document.activeElement;
  el.hidden = !open;
  renderOrderNote();
  if (selector === '#orders-sheet') renderOrdersTab();
  window.fleet.setOverlay(MODALS.some((s) => !$(s).hidden));
  // Move focus into the dialog on open (the page behind is hidden, so a stranded focus is a dead
  // keyboard), and hand it back to whatever opened it on close. A caller that wants a specific
  // field focused still runs after this and wins.
  if (open) {
    const focusable = el.querySelector('input:not([disabled]), button:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])');
    (focusable || el).focus?.();
  } else if (typeof modalOpener?.focus === 'function') {
    modalOpener.focus();
    modalOpener = null;
  }
}
$('#shortcuts-close').addEventListener('click', () => setModal('#shortcuts-sheet', false));
$('#help-btn').addEventListener('click', openShortcutsSheet);

// Shortcuts sheet: rich, grouped, editable. Each row shows the label + description + current
// accelerator. Clicking the accelerator turns the chip into a "listening…" box; press any key
// combo and we save it, Esc cancels, Delete clears to the default.
let shortcutsData = { actions: [], current: {}, defaults: {}, overrides: {} };
let capturing = null; // { id, chip }

async function openShortcutsSheet() {
  shortcutsData = await window.fleet.getShortcuts();
  renderShortcutsSheet();
  setModal('#shortcuts-sheet', true);
}
function renderShortcutsSheet() {
  const list = $('#shortcuts-list');
  if (!list) return;
  const { actions, current, defaults, overrides } = shortcutsData;
  const groups = {};
  for (const a of actions) (groups[a.group] ||= []).push(a);
  list.replaceChildren(...Object.entries(groups).map(([groupName, acts]) => {
    const section = document.createElement('section');
    section.className = 'shortcut-group';
    section.append(Object.assign(document.createElement('h4'), { textContent: groupName }));
    for (const act of acts) {
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const label = document.createElement('div');
      label.className = 'shortcut-label';
      label.append(
        Object.assign(document.createElement('strong'), { textContent: act.label }),
        Object.assign(document.createElement('span'), { textContent: act.description || '' }),
      );
      const chip = document.createElement('button');
      chip.className = 'shortcut-chip';
      chip.textContent = formatAccelerator(current[act.id] || defaults[act.id]);
      chip.dataset.actionId = act.id;
      // Static-scope rows (modifier variants like Shift-click, drag) aren't rebindable.
      if (act.scope === 'renderer' && /inside|address bar/.test(current[act.id] || '')) {
        chip.disabled = true;
        chip.classList.add('readonly');
      }
      if (overrides[act.id]) chip.classList.add('customized');
      row.append(label, chip);
      section.append(row);
    }
    return section;
  }));
}
function formatAccelerator(a) {
  if (!a) return 'None';
  return a
    .replace(/CmdOrCtrl/g, navigator.platform.includes('Mac') ? '⌘' : 'Ctrl')
    .replace(/Cmd/g, '⌘').replace(/Ctrl/g, 'Ctrl')
    .replace(/Shift/g, '⇧').replace(/Alt/g, navigator.platform.includes('Mac') ? '⌥' : 'Alt')
    .replace(/\+/g, ' ');
}

$('#shortcuts-list')?.addEventListener('click', (event) => {
  const chip = event.target.closest('.shortcut-chip');
  if (!chip || chip.disabled) return;
  if (capturing) capturing.chip.classList.remove('capturing');
  capturing = { id: chip.dataset.actionId, chip };
  chip.classList.add('capturing');
  chip.textContent = 'Press a key…';
  chip.focus();
});
window.addEventListener('keydown', async (event) => {
  if (!capturing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    const prev = shortcutsData.current[capturing.id] || shortcutsData.defaults[capturing.id];
    capturing.chip.textContent = formatAccelerator(prev);
    capturing.chip.classList.remove('capturing');
    capturing = null;
    return;
  }
  // Delete clears the override — restore the default.
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    const result = await window.fleet.setShortcut(capturing.id, '');
    if (result?.current) shortcutsData.current = result.current;
    delete shortcutsData.overrides[capturing.id];
    capturing.chip.classList.remove('capturing', 'customized');
    renderShortcutsSheet();
    capturing = null;
    return;
  }
  // Modifier-only keystrokes are a no-op — wait for a real key.
  if (['Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) return;
  event.preventDefault();
  const parts = [];
  if (event.metaKey || event.ctrlKey) parts.push('CmdOrCtrl');
  if (event.shiftKey) parts.push('Shift');
  if (event.altKey) parts.push('Alt');
  // Normalise letters: 'a' → 'A', punctuation stays as is; function keys use 'F1' etc.
  let key = event.key;
  if (key.length === 1) key = key.toUpperCase();
  else if (/^f\d+$/i.test(key)) key = key.toUpperCase();
  parts.push(key);
  const accel = parts.join('+');
  const result = await window.fleet.setShortcut(capturing.id, accel);
  if (result?.error) {
    showNotice(result.error);
  } else {
    shortcutsData.current = result.current;
    shortcutsData.overrides[capturing.id] = accel;
    renderShortcutsSheet();
  }
  capturing = null;
});

$('#shortcuts-reset')?.addEventListener('click', async () => {
  if (!(await ask({ title: 'Reset all shortcuts?', text: 'Every keyboard shortcut goes back to its default.', yes: 'Reset' }))) return;
  const result = await window.fleet.resetShortcuts();
  if (result?.current) {
    shortcutsData.current = result.current;
    shortcutsData.overrides = {};
    renderShortcutsSheet();
    showNotice('Shortcuts restored to defaults.');
  }
});

window.fleet.onShortcutsChanged?.(({ accelerators }) => {
  shortcutsData.current = accelerators;
  if (!$('#shortcuts-sheet').hidden) renderShortcutsSheet();
});

// Recording + Playbooks panel — one modal that acts as the home for everything related to
// capture and replay. Opens on 📜 Playbooks click (or the toolbar Record button also surfaces
// it after a stop). Live-updates to the recording state whenever onState fires, so the Start/Stop
// button in the panel always matches reality.
async function openPlaybooks() {
  // Open the modal FIRST so the user always sees it, then populate. If anything in the list
  // fetch throws, we still render the recording panel and show the empty state instead of silently
  // doing nothing.
  renderRecordingPanel();
  setModal('#playbooks-sheet', true);
  try { await renderPlaybooks(); } catch (error) {
    const list = $('#playbooks-list');
    if (list) list.replaceChildren(Object.assign(document.createElement('p'), {
      className: 'shortcuts-hint',
      textContent: `Could not load playbooks: ${error?.message || error}`,
    }));
  }
}
function renderRecordingPanel() {
  const indicator = $('#recording-indicator');
  const title = $('#recording-title');
  const sub = $('#recording-sub');
  const toggle = $('#recording-toggle');
  if (!indicator) return;
  if (state.recording) {
    indicator.classList.add('active');
    title.textContent = `Recording … ${state.recordedCount ?? 0} action${(state.recordedCount ?? 0) === 1 ? '' : 's'} captured`;
    sub.textContent = 'Every click, input and navigation across all tabs is being saved. Click Stop to save as a playbook.';
    toggle.textContent = 'Stop recording';
    toggle.classList.remove('primary');
    toggle.classList.add('burn');
  } else {
    indicator.classList.remove('active');
    title.textContent = 'Not recording';
    sub.textContent = 'Click Start to capture a flow across all tabs. Stop to save it as a playbook.';
    toggle.textContent = 'Start recording';
    toggle.classList.add('primary');
    toggle.classList.remove('burn');
  }
}
async function renderPlaybooks() {
  const list = $('#playbooks-list');
  if (!list) return;
  const items = await window.fleet.listPlaybooks();
  if (!items || items.length === 0) {
    list.replaceChildren(Object.assign(document.createElement('p'), {
      className: 'shortcuts-hint',
      textContent: 'No playbooks yet. Click Start recording, do a flow, then Stop to save your first.',
    }));
    return;
  }
  list.replaceChildren(...items.map((p) => {
    const row = document.createElement('div');
    row.className = 'playbook-row';
    const info = document.createElement('div');
    info.className = 'playbook-info';
    info.append(
      Object.assign(document.createElement('strong'), { textContent: p.name }),
      Object.assign(document.createElement('span'), {
        textContent: `${p.actionCount} action${p.actionCount === 1 ? '' : 's'} · ${new Date(p.createdAt).toLocaleString()}${p.hostPatterns.length ? ` · ${p.hostPatterns.join(', ')}` : ''}`,
      }),
    );
    const run = Object.assign(document.createElement('button'), { className: 'primary-soft', textContent: '▶ Run on current tab' });
    run.dataset.runId = p.id;
    const rename = Object.assign(document.createElement('button'), { textContent: 'Rename' });
    rename.dataset.renameId = p.id;
    rename.dataset.currentName = p.name;
    const del = Object.assign(document.createElement('button'), { className: 'icon', textContent: '🗑', title: 'Delete playbook' });
    del.dataset.deleteId = p.id;
    row.append(info, run, rename, del);
    return row;
  }));
}
$('#playbooks-open')?.addEventListener('click', openPlaybooks);
$('#playbooks-close')?.addEventListener('click', () => setModal('#playbooks-sheet', false));
$('#recording-toggle')?.addEventListener('click', () => recordBtn.click()); // reuse the toolbar handler
$('#playbooks-list')?.addEventListener('click', async (event) => {
  const runId = event.target.closest('[data-run-id]')?.dataset.runId;
  if (runId) {
    const targetURL = $('#playbook-target-url').value.trim();
    // Build an order-like object from the input fields. Any field left blank falls back to the
    // playbook's recorded value for that step.
    const low = Number($('#playbook-low-seat').value) || null;
    const high = Number($('#playbook-high-seat').value) || low || null;
    const order = {
      section: $('#playbook-section').value.trim() || null,
      row: $('#playbook-row').value.trim() || null,
      lowSeat: low,
      highSeat: high,
      low_seat: low,
      high_seat: high,
      quantity: Number($('#playbook-qty').value) || null,
    };
    // Branch:
    //  - URL given → open a NEW tab at that URL, run the playbook once it loads.
    //  - URL blank → run on the currently focused tab.
    if (targetURL) {
      const result = await window.fleet.runPlaybookOnURL({ url: targetURL, playbookId: runId, order });
      if (result?.error) { showNotice(result.error); return; }
      setModal('#playbooks-sheet', false);
      showNotice(`Opened ${targetURL} and started the playbook.`);
      $('#playbook-target-url').value = '';
      return;
    }
    const tab = selectedTab();
    if (!tab) { showNotice('Select a tab first, or enter an Event URL.'); return; }
    // If the tab already has an attached order from the Orders panel, prefer any blanks from the
    // form falling back to that; otherwise the form fields win.
    const tabOrder = tab.orderId ? orderState.orders.find((o) => String(o.id) === String(tab.orderId)) : null;
    const merged = tabOrder ? { ...tabOrder, ...Object.fromEntries(Object.entries(order).filter(([, v]) => v != null)) } : order;
    const result = await window.fleet.runPlaybook({ tabId: tab.id, playbookId: runId, order: merged });
    if (result?.error) showNotice(result.error);
    else { setModal('#playbooks-sheet', false); showNotice('Playbook started on the current tab.'); }
    return;
  }
  const renameBtn = event.target.closest('[data-rename-id]');
  if (renameBtn) {
    const id = renameBtn.dataset.renameId;
    const current = renameBtn.dataset.currentName || '';
    // Inline rename: swap the strong element for an input, bind Enter / Esc.
    const row = renameBtn.closest('.playbook-row');
    const strong = row.querySelector('.playbook-info strong');
    const input = Object.assign(document.createElement('input'), { type: 'text', value: current, className: 'playbook-rename-input' });
    strong.replaceWith(input);
    input.focus();
    input.select();
    let committed = false;
    const commit = async (save) => {
      // Enter/Escape commits remove the input from the DOM, which fires blur and would call
      // commit a second time. The flag collapses that into one call.
      if (committed) return;
      committed = true;
      const next = input.value.trim();
      if (save && next && next !== current) {
        const result = await window.fleet.renamePlaybook({ id, name: next });
        if (result?.error) showNotice(result.error);
        else await renderPlaybooks();
      } else {
        await renderPlaybooks();
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commit(true);
      else if (e.key === 'Escape') commit(false);
    });
    input.addEventListener('blur', () => commit(true));
    return;
  }
  const deleteId = event.target.closest('[data-delete-id]')?.dataset.deleteId;
  if (deleteId) {
    if (!(await ask({ title: 'Delete this playbook?', text: 'This cannot be undone.', yes: 'Delete', danger: true }))) return;
    await window.fleet.deletePlaybook(deleteId);
    renderPlaybooks();
  }
});

// Live playbook-progress toasts (coalesced).
window.fleet.onPlaybookProgress?.((info) => {
  if (info.status === 'done') showNotice(`Playbook completed (${info.step} steps).`);
  else if (info.status === 'miss') showNotice(`Playbook step ${info.step}: target missing — ${info.detail || ''}`, 8000);
  else if (info.status === 'error') showNotice(`Playbook step ${info.step}: ${info.detail || 'error'}`, 8000);
});

// Developer test harness for the Ticketmaster seat matcher. Two paths from this modal:
//   - "Inject into current tab" — reuses the current tab, assumes you're already on a TM event page.
//   - "Open full flow in new tab" — opens the TM search for the given event name/date in a NEW tab
//     and attaches the payload, so when you click into the right event the overlay fires on its own.
// Auto-click flag drives whether the overlay auto-presses the first match + add-to-cart (test-only).
function openSeatTest() {
  setModal('#seat-test-sheet', true);
  $('#seat-test-form').elements.eventName.focus();
  $('#seat-test-status').textContent = '';
}
function readSeatTestPayload() {
  const form = $('#seat-test-form');
  const payload = {
    eventName: form.elements.eventName.value.trim(),
    occursAt: form.elements.occursAt.value.trim(),
    quantity: Number(form.elements.quantity.value) || null,
    section: form.elements.section.value.trim(),
    row: form.elements.row.value.trim(),
    lowSeat: Number(form.elements.lowSeat.value) || null,
    highSeat: Number(form.elements.highSeat.value) || null,
    autoClick: $('#seat-test-autoclick').checked,
  };
  if (payload.lowSeat && !payload.highSeat) payload.highSeat = payload.lowSeat;
  return payload;
}
$('#seat-test-close').addEventListener('click', () => setModal('#seat-test-sheet', false));
$('#seat-test-cancel').addEventListener('click', () => setModal('#seat-test-sheet', false));
$('#seat-test-inject').addEventListener('click', async () => {
  const payload = readSeatTestPayload();
  if (!payload.section && !payload.row && !payload.lowSeat) {
    $('#seat-test-status').textContent = 'Give at least one of section, row, or low seat.';
    return;
  }
  const result = await window.fleet.testSeatMatch(payload);
  if (result?.error) {
    $('#seat-test-status').textContent = result.error;
    return;
  }
  setModal('#seat-test-sheet', false);
  showNotice('Seat matcher injected. Watch the top-right banner on the current tab.');
});
$('#seat-test-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = readSeatTestPayload();
  if (!payload.eventName) {
    $('#seat-test-status').textContent = 'Enter an event name to open the full flow.';
    return;
  }
  const result = await window.fleet.testSeatMatchFlow(payload);
  if (result?.error) {
    $('#seat-test-status').textContent = result.error;
    return;
  }
  setModal('#seat-test-sheet', false);
  showNotice(`Opened Ticketmaster search for "${payload.eventName}". Click into the event — the overlay will fire.`);
});
window.fleet.onOpenSeatTest(openSeatTest);
$('#seat-test-open').addEventListener('click', openSeatTest);

// Recorder toolbar button. Label + style updates come from render() reading state.recording.
const recordBtn = $('#record-toggle');
recordBtn.addEventListener('click', async () => {
  if (state.recording) {
    // Stop without a name so main returns the captured actions. The user reviews them (uncheck
    // steps, insert waits), then clicks Save in the review modal. The raw file main dumps along
    // the way is the backup if the user Cancels.
    const orderContext = selectedTab()?.orderId
      ? orderState.orders.find((o) => String(o.id) === String(selectedTab().orderId))
      : null;
    const result = await window.fleet.stopRecording({ orderContext });
    if (!result || result.count === 0) {
      showNotice('Nothing was recorded.');
      return;
    }
    openRecordingReview(result.actions || [], orderContext);
  } else {
    await window.fleet.startRecording();
    showNotice('Recording. Click Stop when you’re done — you’ll get a chance to prune steps.', 6000);
  }
});
// Review modal: let the user prune steps and insert waits before the recording becomes a playbook.
// Model: { action, keep } rows. 'wait' rows carry { action: { type: 'wait', ms }, keep: true }.
let reviewRows = [];
let reviewOrderContext = null;
function openRecordingReview(actions, orderContext) {
  reviewRows = actions.map((action) => ({ action, keep: true }));
  reviewOrderContext = orderContext;
  $('#recording-review-name').value = `Playbook ${new Date().toLocaleString()}`;
  renderReviewList();
  setModal('#recording-review-sheet', true);
}
function reviewLabel(action) {
  if (action.type === 'wait') return `${action.ms}ms pause`;
  const el = action.el || {};
  const bits = [el.text, el.attrs?.['aria-label'], el.attrs?.name, el.attrs?.placeholder, action.url, action.key]
    .filter(Boolean).map((v) => String(v).slice(0, 60));
  if (action.type === 'input' || action.type === 'change') bits.unshift(action.value ? `“${String(action.value).slice(0, 40)}”` : '(blank)');
  return bits[0] || el.tag || action.type;
}
function renderReviewList() {
  const list = $('#recording-review-list');
  list.replaceChildren();
  reviewRows.forEach((row, index) => {
    // Insertion button before every row (and one at the end below) so the user can drop a wait
    // anywhere in the sequence.
    const insert = document.createElement('div');
    insert.className = 'review-insert';
    const btn = Object.assign(document.createElement('button'), { textContent: '+ wait' });
    btn.addEventListener('click', () => {
      reviewRows.splice(index, 0, { action: { type: 'wait', ms: 500 }, keep: true });
      renderReviewList();
    });
    insert.append(btn);
    list.append(insert);

    const el = document.createElement('div');
    el.className = `review-row${row.keep ? '' : ' disabled'}${row.action.type === 'wait' ? ' wait' : ''}`;
    const check = Object.assign(document.createElement('input'), { type: 'checkbox', checked: row.keep });
    check.addEventListener('change', () => { row.keep = check.checked; renderReviewList(); });
    const kind = Object.assign(document.createElement('span'), { className: 'kind', textContent: row.action.type });
    el.append(check, kind);
    if (row.action.type === 'wait') {
      const ms = Object.assign(document.createElement('input'), { type: 'number', min: '0', max: '60000', step: '100', value: String(row.action.ms) });
      ms.addEventListener('input', () => { row.action.ms = Math.max(0, Math.min(60000, Number(ms.value) || 0)); });
      const label = Object.assign(document.createElement('span'), { className: 'label', textContent: 'ms' });
      el.append(ms, label);
    } else {
      const label = Object.assign(document.createElement('span'), { className: 'label', textContent: reviewLabel(row.action) });
      el.append(label);
    }
    list.append(el);
  });
  const tail = document.createElement('div');
  tail.className = 'review-insert';
  const tailBtn = Object.assign(document.createElement('button'), { textContent: '+ wait' });
  tailBtn.addEventListener('click', () => {
    reviewRows.push({ action: { type: 'wait', ms: 500 }, keep: true });
    renderReviewList();
  });
  tail.append(tailBtn);
  list.append(tail);
}
$('#recording-review-close')?.addEventListener('click', () => setModal('#recording-review-sheet', false));
$('#recording-review-cancel')?.addEventListener('click', () => {
  setModal('#recording-review-sheet', false);
  showNotice('Recording not saved. The raw backup is in TabSolo’s data folder.', 6000);
});
$('#recording-review-save')?.addEventListener('click', async () => {
  const name = $('#recording-review-name').value.trim();
  if (!name) { showNotice('Give the playbook a name.'); return; }
  const actions = reviewRows.filter((r) => r.keep).map((r) => r.action);
  if (actions.length === 0) { showNotice('Nothing to save — every step is unchecked.'); return; }
  const result = await window.fleet.saveLastRecordingAsPlaybook({ name, orderContext: reviewOrderContext, actions });
  if (result?.error) { showNotice(result.error); return; }
  setModal('#recording-review-sheet', false);
  showNotice(`Saved playbook "${result.playbook.name}" with ${result.playbook.actions.length} actions.`, 6000);
  openPlaybooks();
});

function renderRecorderButton() {
  if (state.recording) {
    recordBtn.textContent = `⏹ Stop (${state.recordedCount ?? 0})`;
    recordBtn.style.background = '#c91c1c';
    recordBtn.style.color = '#fff';
    recordBtn.style.borderColor = '#c91c1c';
  } else {
    recordBtn.textContent = '🔴 Record';
    recordBtn.style.background = '';
    recordBtn.style.color = '';
    recordBtn.style.borderColor = '';
  }
}
for (const selector of MODALS) {
  // Clicking the backdrop closes.
  $(selector).addEventListener('click', (event) => {
    if (event.target === $(selector)) setModal(selector, false);
  });
}

try {
  const saved = localStorage.getItem('theme');
  if (saved) applyTheme(saved);
} catch {}

// ---------- Settings & updates ----------

let updateInfo = { version: '', supported: false, settings: { autoDownload: true, notifyUpdates: true }, status: { kind: 'idle' }, lastChecked: null };
let bannerDismissedFor = null;

function describeUpdate({ status, supported, settings }) {
  switch (status.kind) {
    case 'unsupported': return "Updates are only available in the installed app.";
    case 'checking': return 'Checking for updates…';
    case 'up-to-date': return "You're on the latest version.";
    case 'available': return settings.autoDownload || status.downloading
      ? `Version ${status.version} is available — downloading…`
      : `Version ${status.version} is available.`;
    case 'progress': return `Downloading ${status.version ? `version ${status.version}` : 'update'} — ${status.percent}%`;
    case 'downloaded': return `Version ${status.version} is ready. Restart to install — your profiles and tabs are kept.`;
    case 'error': return `Couldn't check for updates: ${status.message}`;
    default: return supported ? 'Checks automatically every 2 hours.' : '';
  }
}

function renderUpdates() {
  const { status, supported, settings, version, lastChecked } = updateInfo;
  $('#app-version').textContent = version;
  const stateEl = $('#update-state');
  stateEl.textContent = describeUpdate(updateInfo);
  stateEl.classList.toggle('error', status.kind === 'error');
  stateEl.classList.toggle('ok', status.kind === 'up-to-date' || status.kind === 'downloaded');
  const progress = $('#update-progress');
  progress.hidden = status.kind !== 'progress';
  progress.value = status.percent ?? 0;
  const canDownload = status.kind === 'available' && !settings.autoDownload && !status.downloading;
  $('#settings-download').hidden = !canDownload;
  $('#settings-install').hidden = status.kind !== 'downloaded';
  const check = $('#settings-check');
  check.disabled = !supported || ['checking', 'progress'].includes(status.kind);
  check.hidden = status.kind === 'downloaded';
  check.textContent = status.kind === 'checking' ? 'Checking…' : 'Check for updates';
  $('#setting-notify').checked = settings.notifyUpdates;
  $('#setting-autodownload').checked = settings.autoDownload;
  $('#setting-match-tz').checked = settings.matchProxyTimezone !== false;
  $('#setting-native-apis').checked = settings.nativePageAPIs === true;
  $('#setting-human-input').checked = settings.humanInput !== false;
  $('#setting-seat-prices').checked = settings.seatPrices !== false;
  $('#setting-throttle-bg').checked = settings.throttleBackground !== false;
  $('#setting-fresh-start').checked = settings.freshStart === true;
  $('#setting-auto-open-orders').checked = settings.autoOpenOrders === true;
  $('#setting-orders-page').checked = settings.ordersPage === true;
  $('#setting-order-alarm').checked = settings.orderAlarm !== false;
  $('#setting-alert-sound').checked = settings.alertSound !== false;
  renderOrdersTab();
  $('#setting-telemetry').checked = settings.telemetryEnabled !== false; // on by default; unchecking opts out
  $('#update-checked').textContent = lastChecked ? `Last checked ${new Date(lastChecked).toLocaleString()}` : '';

  // Banner under the toolbar: only for news worth acting on, and only when notifications are on.
  // A check the user started from Settings reports there instead.
  const key = `${status.kind}:${status.version ?? ''}`;
  const news = (status.kind === 'downloaded') || (status.kind === 'available' && canDownload)
    || (['available', 'progress'].includes(status.kind) && settings.notifyUpdates && !status.manual);
  const banner = $('#update-banner');
  banner.hidden = !settings.notifyUpdates || !news || bannerDismissedFor === key
    || (status.kind === 'progress' && bannerDismissedFor === `available:${status.version ?? ''}`);
  $('#update-text').textContent = describeUpdate(updateInfo);
  $('#update-download').hidden = !canDownload;
  $('#update-install').hidden = status.kind !== 'downloaded';
}

async function openSettings() {
  $('#setting-theme').value = document.documentElement.dataset.theme ?? 'system';
  renderSyncSettings();
  renderPortalSettings();
  renderDiscoverySettings();
  renderTextChest();
  updateInfo = await window.fleet.getUpdateInfo();
  renderUpdates();
  setModal('#settings-sheet', true);
  $('#settings-close').focus();
  await renderLicense().catch(() => {}); // it shows or hides the License section
  renderSettingsNav();
}

// The menu down the side of Settings: one entry per section shown, and it follows the scroll.
const settingsSections = () => [...document.querySelectorAll('#settings-body > .settings-group:not([hidden])')];
function renderSettingsNav() {
  $('#settings-nav').replaceChildren(...settingsSections().map((section, i) => {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: section.querySelector('h3').textContent });
    button.addEventListener('click', () => section.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    button.classList.toggle('active', i === 0);
    return button;
  }));
  markSettingsSection();
}
function markSettingsSection() {
  const body = $('#settings-body');
  const sections = settingsSections();
  const top = body.getBoundingClientRect().top + 24;
  let at = sections.findLastIndex((section) => section.getBoundingClientRect().top <= top);
  if (body.scrollTop + body.clientHeight >= body.scrollHeight - 4) at = sections.length - 1; // the last ones may never reach the top
  [...$('#settings-nav').children].forEach((button, i) => button.classList.toggle('active', i === Math.max(0, at)));
}
$('#settings-body').addEventListener('scroll', markSettingsSection, { passive: true });

window.fleet.onUpdateStatus((info) => {
  updateInfo = info;
  renderUpdates();
});
window.fleet.onOpenSettings(openSettings);
$('#settings-open').addEventListener('click', openSettings);
$('#launcher-settings').addEventListener('click', openSettings);
$('#settings-close').addEventListener('click', () => setModal('#settings-sheet', false));
async function renderLicense() {
  const { key, plan } = await window.fleet.getLicenseInfo();
  $('#license-group').hidden = !key;
  $('#license-key').textContent = key ?? '';
  $('#license-manage').hidden = plan === 'beta';
}
$('#license-manage').addEventListener('click', async () => {
  const result = await window.fleet.manageSubscription();
  if (!result.ok) showNotice(result.error === 'no_subscription'
    ? 'This license isn’t a subscription, so there is nothing to manage.'
    : 'Can’t open the subscription page. Check your connection and try again.', 6000);
});
$('#license-deactivate').addEventListener('click', async () => {
  if (!(await ask({ title: 'Deactivate TabSolo on this computer?', text: 'All tabs close and TabSolo restarts. You can activate here again with your license key.', yes: 'Deactivate', danger: true }))) return;
  const button = $('#license-deactivate');
  button.disabled = true;
  const result = await window.fleet.deactivateLicense();
  if (result.ok) return;
  button.disabled = false;
  showNotice(result.error === 'network_error' || result.error === 'TypeError' || result.error === 'AbortError'
    ? 'Can’t reach the license server, so this computer is still active. Check your connection and try again.'
    : `Could not deactivate: ${result.error}`, 6000);
});
$('#settings-check').addEventListener('click', async () => {
  updateInfo = { ...updateInfo, status: { kind: 'checking', manual: true } };
  renderUpdates();
  try {
    updateInfo = await window.fleet.checkForUpdate();
  } catch {
    // Don't leave the button stuck on "Checking…" and disabled if the call rejects.
    updateInfo = { ...updateInfo, status: { kind: 'idle' } };
    showNotice('Update check failed. Check your connection and try again.', 6000);
  }
  renderUpdates();
});
const downloadUpdate = async () => {
  updateInfo = await window.fleet.downloadUpdate();
  renderUpdates();
};
$('#settings-download').addEventListener('click', downloadUpdate);
$('#update-download').addEventListener('click', downloadUpdate);
$('#settings-install').addEventListener('click', () => window.fleet.installUpdate());
$('#update-install').addEventListener('click', () => window.fleet.installUpdate());
$('#update-dismiss').addEventListener('click', () => {
  const { status } = updateInfo;
  bannerDismissedFor = `${status.kind}:${status.version ?? ''}`;
  renderUpdates();
});
for (const [selector, key] of [['#setting-notify', 'notifyUpdates'], ['#setting-autodownload', 'autoDownload'], ['#setting-match-tz', 'matchProxyTimezone'], ['#setting-native-apis', 'nativePageAPIs'], ['#setting-human-input', 'humanInput'], ['#setting-seat-prices', 'seatPrices'], ['#setting-throttle-bg', 'throttleBackground'], ['#setting-fresh-start', 'freshStart'], ['#setting-auto-open-orders', 'autoOpenOrders'], ['#setting-orders-page', 'ordersPage'], ['#setting-order-alarm', 'orderAlarm'], ['#setting-alert-sound', 'alertSound'], ['#setting-telemetry', 'telemetryEnabled']]) {
  $(selector).addEventListener('change', async (event) => {
    updateInfo = await window.fleet.saveSettings({ [key]: event.target.checked });
    renderUpdates();
  });
}
$('#setting-theme').addEventListener('change', (event) => {
  applyTheme(event.target.value);
  try { localStorage.setItem('theme', event.target.value); } catch {}
});
window.fleet.getUpdateInfo().then((info) => {
  updateInfo = info;
  renderUpdates();
});

// ---------- SMS codes: the shared TextChest key ----------

const textChestForm = $('#textchest-form');
async function renderTextChest(info, note) {
  info ??= await window.fleet.getTextChest();
  textChestForm.elements.key.value = '';
  textChestForm.elements.key.placeholder = info.hasKey ? 'Saved — paste a new key to replace it' : 'Paste your TextChest API key';
  $('#textchest-clear').hidden = !info.hasKey;
  const status = $('#textchest-status');
  status.classList.toggle('error', Boolean(info.error));
  status.textContent = info.error || info.warning || note || (info.hasKey ? 'A key is saved.' : 'Not set up yet.');
}
async function saveTextChest(input, note) {
  const result = await window.fleet.saveTextChest(input);
  await renderTextChest(result, result.error ? '' : note);
  await refreshProfiles(); // accounts with an SMS number gain or lose their OTP row
}
textChestForm.addEventListener('submit', (event) => {
  event.preventDefault();
  saveTextChest({ key: textChestForm.elements.key.value }, 'Saved.');
});
$('#textchest-clear').addEventListener('click', () => saveTextChest({ clear: true }, 'Removed.'));

// ---------- Automatiq Sync: settings ----------

const syncForm = $('#sync-form');
async function renderSyncSettings(info) {
  info ??= await window.fleet.getSyncSettings();
  syncForm.elements.companyId.value = info.companyId;
  syncForm.elements.apiToken.value = '';
  syncForm.elements.apiToken.placeholder = info.hasToken ? 'Saved — paste a new token to replace it' : 'Paste your Sync API token';
  $('#sync-clear').hidden = !info.hasToken;
  const status = $('#sync-status');
  status.classList.remove('ok', 'error');
  status.textContent = info.source === 'settings' ? 'Connected with your saved credentials.'
    : info.source === 'env' ? 'Using development credentials from .env.local until you save your own.'
      : 'Not set up yet.';
}
async function saveSync(extra = {}) {
  const result = await window.fleet.saveSyncSettings({
    companyId: syncForm.elements.companyId.value,
    apiToken: syncForm.elements.apiToken.value,
    ...extra,
  });
  if (result.error) {
    $('#sync-status').textContent = result.error;
    $('#sync-status').classList.add('error');
    return false;
  }
  await renderSyncSettings(result);
  if (result.warning) $('#sync-status').textContent = result.warning;
  return true;
}
syncForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (await saveSync()) $('#sync-status').textContent = 'Saved.';
});
$('#sync-clear').addEventListener('click', () => saveSync({ apiToken: '', clearToken: true }));
$('#sync-test').addEventListener('click', async () => {
  const status = $('#sync-status');
  // Save first so the test uses what's typed.
  if ((syncForm.elements.companyId.value || syncForm.elements.apiToken.value) && !(await saveSync())) return;
  status.classList.remove('ok', 'error');
  status.textContent = 'Testing…';
  const result = await window.fleet.testSync();
  status.classList.add(result.error ? 'error' : 'ok');
  status.textContent = result.error ?? `Connected — ${result.count.toLocaleString()} orders on your account.`;
});

// ---------- The order on this tab (the order note) ----------
//
// A tab opened from an order (Search, or the auto-open watcher) carries that order. It shows on a
// note: a small window of its own over the page, moved by its title and folded down to it, so it
// takes no room from the profile in the side panel. It shows at once from what the tab already
// holds; the full record (customer, who the tickets go to, seats, what the portal knows) then
// replaces it and is asked for again every ORDER_REFRESH_MS while it is on screen, so a change in
// Automatiq shows up without a click.
// Automatiq allows 100 requests a minute per token, shared with the portal and everyone on it. With
// the Orders page on, its list (one request every 10 seconds) already says when this order changes, so
// the note asks for the order only then; without it, every ORDER_REFRESH_MS (two requests each time).
const ORDER_REFRESH_MS = 30000;
const orderSection = $('#order-section');
// Every order on screen has a note of its own, so opening a second order never takes the first one's
// note away. The first note uses the section from the page, each further one a copy of it as it started.
const orderTemplate = orderSection.cloneNode(true);
const orderHome = orderSection.parentElement;
// { section, name, win, shown, order }. win: the note's window, opened the first time it shows an order;
// null if it can't open. shown: its height as main was last told, 0 while it is not on screen.
// order: the order it shows now, null while it is free for the next one.
const noteSlots = [];

/** The note showing this order: its own, else one that is free, else a new one. */
function noteSlotFor(order) {
  let slot = noteSlots.find((s) => s.order && String(s.order.id) === String(order.id)) ?? noteSlots.find((s) => !s.order);
  if (!slot) {
    slot = { section: noteSlots.length ? orderTemplate.cloneNode(true) : orderSection, name: `order-note-${noteSlots.length}`, win: undefined, shown: 0, order: null };
    slot.section.addEventListener('click', (event) => onNoteClick(slot, event));
    noteSlots.push(slot);
  }
  slot.order = order;
  return slot;
}

/** The note's window with its order moved into it. Null if it can't open: the order then stays at the top of the side panel. */
function orderNoteWindow(slot) {
  if (slot.win === null || (slot.win && !slot.win.closed)) return slot.win;
  // A blank window keeps this page's origin, so the order is drawn into it from here.
  slot.win = window.open('about:blank', slot.name);
  if (!slot.win) {
    if (!slot.section.isConnected) orderHome.prepend(slot.section);
    return null;
  }
  slot.shown = 0; // a new window starts hidden, so it is told its height once styled
  const sheet = Object.assign(slot.win.document.createElement('link'), { rel: 'stylesheet', href: new URL('styles.css', location.href).href });
  sheet.addEventListener('load', renderOrderNote); // the note is shown once it is styled: only then can it be measured
  slot.win.document.title = 'Order';
  slot.win.document.head.append(sheet);
  slot.win.document.body.className = 'order-note';
  slot.win.document.body.append(slot.section);
  return slot.win;
}
// An order clicked on the Orders page is pinned: its note stays over every tab until its × is pressed,
// so its event can be opened in whichever tab is in front. A tab's own order has a note while that tab is in front.
let pinnedOrders = []; // oldest first
const isPinned = (id) => pinnedOrders.some((order) => String(order.id) === String(id));
/** The orders with a note on screen: every pinned one, then the order of the tab in front when it isn't one of them. */
function heldOrders() {
  if (state.mode !== 'browser') return [];
  const own = selectedTab()?.order;
  return own && !isPinned(own.id) ? [...pinnedOrders, own] : pinnedOrders;
}
const orderDetails = new Map(); // Automatiq order id -> what orders:detail last answered
const ordersBusy = new Set();

async function refreshOrder(id) {
  const key = String(id ?? '');
  if (!/^\d+$/.test(key) || ordersBusy.has(key)) return;
  ordersBusy.add(key);
  try {
    orderDetails.set(key, await window.fleet.orderDetail(id));
  } catch {
    // The next refresh tries again.
  } finally {
    ordersBusy.delete(key);
  }
  renderOrderNote();
}
setInterval(() => {
  if (document.hidden || ordersKept()) return;
  for (const slot of noteSlots) if (slot.order && slot.shown) refreshOrder(slot.order.id);
}, ORDER_REFRESH_MS);

const filled = (value) => value !== null && value !== undefined && value !== '';
const seatText = (order) => order.seats ?? [order.low_seat, order.high_seat].filter(filled).filter((seat, i, all) => all.indexOf(seat) === i).join('–');
/** The type a piece of text names. Our scraper's tags are "resale broker", "resale fan inventory", "resale" and "standard"; resale with no more said is a fan's, as the portal reads it. */
function kindIn(text) {
  const words = String(text ?? '').toUpperCase();
  if (/\bBROKER\b/.test(words)) return { key: 'broker', label: 'Broker' };
  if (/\bRESALE\b|\bFAN\b/.test(words)) return { key: 'fan', label: 'Fan' };
  if (/\bSTANDARD\b/.test(words)) return { key: 'standard', label: 'Standard' };
  return null;
}
/**
 * Fan or broker inventory (or standard), from the listing tags Automatiq keeps on the order, or from the
 * listing's internal notes: the team writes the type there, and the notes come with every order while
 * the tags often arrive only later. Broker in either one wins, as before; otherwise the tags are asked
 * first, so a word in the notes ("fan club") never turns a standard ticket into a fan's.
 */
function inventoryKind(order) {
  const tags = order.last_seen_inventory_tags ?? order.inventory_tags;
  const said = [Array.isArray(tags) ? tags.join(' ') : tags, order.last_seen_internal_notes ?? order.internal_notes].map(kindIn);
  return said.find((kind) => kind?.key === 'broker') ?? said.find(Boolean) ?? null;
}
/** The marketplace the order was sold on, coloured as on the Orders page. */
const marketplacePill = (order) => (order.marketplace
  ? Object.assign(document.createElement('span'), { className: `marketplace-pill mp-${String(order.marketplace).replace(/[^a-z0-9_]/gi, '-').toLowerCase()}`, textContent: titleCase(order.marketplace), title: `Sold on ${titleCase(order.marketplace)}` })
  : '');
const kindBadge = (order) => {
  const kind = inventoryKind(order);
  return kind ? Object.assign(document.createElement('span'), { className: `kind-badge k-${kind.key}`, textContent: kind.label, title: `${kind.label} inventory` }) : '';
};

// The pinned orders go to main too, which marks each one's section and row on the tab showing its event.
// Newest first: where two of them could both go on a page, main marks the one opened last.
let pinSent = '[]';
function sendPinnedOrders() {
  const orders = pinnedOrders.map((order) => ({ ...order, ...orderDetails.get(String(order.id))?.order })).reverse();
  const key = JSON.stringify(orders.map((order) => [order.id, order.event_url, order.section, order.row, order.low_seat, order.high_seat]));
  if (key === pinSent) return;
  pinSent = key;
  window.fleet.pinOrder(JSON.parse(JSON.stringify(orders)));
}

/** Tells main how tall a note is now; 0 puts it away. */
function showNote(slot, height) {
  if (height === slot.shown) return;
  slot.shown = height;
  if (slot.win) window.fleet.showOrderNote(slot.name, height);
}

/** Gives every order on screen its note, and puts away the note of an order that is no longer held. */
function renderOrderNote() {
  sendPinnedOrders();
  const held = heldOrders();
  for (const slot of noteSlots) {
    if (!slot.order || held.some((order) => String(order.id) === String(slot.order.id))) continue;
    slot.order = null;
    slot.section.hidden = true;
    delete slot.section.dataset.order;
    showNote(slot, 0);
  }
  // A dialog or the Orders page covers the tab, so the tab's notes step aside with it.
  const covered = MODALS.some((selector) => !$(selector).hidden);
  for (const order of held) {
    const slot = noteSlotFor(order);
    const { section } = slot;
    section.hidden = false;
    section.querySelector('#order-unpin').hidden = !isPinned(order.id);
    drawOrder(slot);
    const note = covered ? null : orderNoteWindow(slot);
    let height = 0;
    if (note?.document.styleSheets.length) {
      note.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
      // As tall as what it shows (main keeps it inside the window); folded, as tall as its title.
      const rows = section.querySelector('#order-rows');
      height = Math.ceil(section.querySelector('.note-head').getBoundingClientRect().height + (rows.hidden ? 0 : rows.scrollHeight));
    } else if (slot.win === null) {
      height = 1; // no note window: the order is at the top of the side panel
    }
    showNote(slot, height);
  }
}

// ---------- How long an order takes ----------
// The clock starts when a rep opens an order and stops when it's confirmed or marked Done (kept in main).
const orderTimes = new Map(); // order id -> { startedAt, doneAt }
const took = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
};
function orderClock(times) {
  if (!times?.startedAt) return '';
  const span = Object.assign(document.createElement('span'), { className: 'order-clock' });
  span.dataset.started = times.startedAt;
  if (times.doneAt) Object.assign(span, { textContent: `✓ ${took(times.doneAt - times.startedAt)}`, title: 'Time from opening this order to finishing it' });
  else Object.assign(span, { textContent: `⏱ ${took(Date.now() - times.startedAt)}`, title: 'Time since this order was opened' });
  if (times.doneAt) span.dataset.done = times.doneAt;
  return span;
}
setInterval(() => {
  for (const el of new Set([document, ...noteSlots.map((slot) => slot.section)].flatMap((root) => [...root.querySelectorAll('.order-clock:not([data-done])')]))) {
    el.textContent = `⏱ ${took(Date.now() - Number(el.dataset.started))}`;
  }
}, 1000);
/** Opening an order starts its clock (once: an order already being worked keeps its start). */
function startOrderClock(order) {
  if (order && (order.localStatus ?? 'new') === 'new' && !orderTimes.get(String(order.id))?.startedAt) window.fleet.setOrderStatus(order.id, 'working');
}

function drawOrder(slot) {
  const { section, order: held } = slot;
  const latest = orderDetails.get(String(held.id));
  // Coming to an order's tab asks for it afresh: what was kept from last time only fills the wait.
  if (!latest || section.dataset.order !== String(held.id)) refreshOrder(held.id);
  section.dataset.order = held.id;
  const order = { ...held, ...latest?.order };
  // Rebuild only when what is shown changed, so a refresh never disturbs a selection or a scroll.
  const times = orderTimes.get(String(order.id));
  const key = JSON.stringify([order, latest?.error, latest?.portalError, times]);
  if (section.dataset.key === key) return;
  section.dataset.key = key;
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);

  // The title bar is the whole note when folded: the event and the price, and under them (only then,
  // styles.css) the seats and whose tickets to buy, which the open note shows big instead.
  const seatFacts = [['Sec', order.section], ['Row', order.row], ['Seats', seatText(order)], ['Qty', order.quantity]].filter(([, value]) => filled(value));
  section.querySelector('#order-title').replaceChildren(
    el('span', { className: `status-dot s-${order.status ?? 'unknown'}`, title: titleCase(order.status ?? '') }),
    el('span', { className: 'note-summary', title: `Order #${order.order_id ?? order.id ?? ''}`, textContent: order.event_name ?? `#${order.order_id ?? order.id ?? ''}` }),
    filled(order.total) ? el('b', { className: 'note-total', textContent: money(order.total), title: 'Order total' }) : '',
  );
  section.querySelector('.note-seats').textContent = [...seatFacts.map(([label, value]) => `${label} ${value}`), inventoryKind(order)?.label].filter(Boolean).join(' · ');

  const rows = [];
  const head = el('div', { className: 'note-event' });
  // When (and how soon) on one line, where on the next.
  const whenWhere = [[eventDate(order.occurs_at), untilEvent(order.occurs_at)], [order.venue_name ?? order.venue, order.city]];
  head.append(...whenWhere.map((parts, i) => parts.filter(Boolean).join(i ? ', ' : ' · ')).filter(Boolean).map((textContent) => el('span', { textContent })));
  const meta = el('div', { className: 'order-meta' });
  meta.append(statusPill(order.status), marketplacePill(order), kindBadge(order), orderClock(times));
  rows.push(head, meta, el('p', { id: 'order-seat-status', className: 'seat-status', hidden: true }));
  if (order.issue_note) rows.push(el('p', { className: 'order-issue', textContent: `Flagged: ${order.issue_note}. Clear the flag in the portal to confirm.` }));

  // The seats, big: each one copies with a click. (The total is in the title.)
  const seats = el('div', { className: 'seat-chips' });
  for (const [label, value] of seatFacts) {
    const chip = iconButton('', 'copy', `Copy ${label}`, { value, label });
    chip.className = 'seat-chip';
    chip.append(el('small', { textContent: label }), el('b', { textContent: String(value) }));
    seats.append(chip);
  }
  rows.push(seats);

  const actions = el('div', { className: 'pd-actions' });
  // Opens in the tab in front: the event page when known, else a Ticketmaster search for it.
  const eventURL = /^https:\/\//i.test(order.event_url ?? '') ? order.event_url : null;
  const target = eventURL ?? (order.event_name && `https://www.ticketmaster.com/search?q=${encodeURIComponent(order.event_name)}`);
  if (target) actions.append(Object.assign(iconButton(eventURL ? 'Open event' : 'Search event', 'open-event', `Open ${eventURL ? 'the event page' : 'a Ticketmaster search for it'} in this tab`, { value: target }), { className: 'primary-soft' }));
  if (eventURL) actions.append(iconButton('⧉ Link', 'copy', `Copy the event link: ${eventURL}`, { value: eventURL, label: 'the event link' }));
  if (NEEDS_ACTION.includes(order.status)) {
    const confirmIt = confirmButton(order);
    confirmIt.dataset.action = 'confirm-order';
    actions.append(confirmIt);
  }
  actions.append(iconButton('↻', 'refresh-order', 'Get the latest from Automatiq now'));
  rows.push(actions);

  const facts = [['Order #', order.order_id], ['Send to', order.transfer_to_email], ['Problem', order.error_reason && titleCase(order.error_reason)]].filter(([, value]) => filled(value));
  for (const [label, value] of facts) {
    const extra = label === 'Send to' ? [iconButton('⇥', 'insert-note-value', 'Type transfer email into focused page field', { value: String(value), label })] : [];
    rows.push(detailRow(label, String(value), { extra }));
  }
  if (order.accounts?.length) {
    rows.push(detailHeading('Accounts with tickets'), ...order.accounts.slice(0, 3).map((account) => {
      const matched = profiles.find((p) => String(p.email ?? '').trim().toLowerCase() === String(account.email ?? '').trim().toLowerCase());
      const extra = matched ? [iconButton('↗', 'switch-holder', `Switch tab to ${matched.profile}`, { profileId: matched.id })] : [];
      const row = detailRow(`${account.tickets} tix`, account.email, { extra });
      row.title = (account.sections ?? []).length ? `Sections ${account.sections.join(', ')}` : '';
      return row;
    }));
  }
  const problem = latest?.error ?? latest?.portalError;
  if (problem) rows.push(el('p', { className: 'hint', textContent: problem }));
  section.querySelector('#order-rows').replaceChildren(...rows);
  showSeatStatus();
}

// What the seat finder found on the page in front, for the order shown: one line here instead of a box
// on the page.
let seatStatus = null;
function showSeatStatus() {
  for (const { section, order: held } of noteSlots) {
    const line = section.querySelector('#order-seat-status');
    if (!line) continue;
    const mine = seatStatus && held && String(seatStatus.orderId) === String(held.order_id ?? held.id);
    line.hidden = !mine;
    if (!mine) continue;
    line.textContent = seatStatus.text;
    line.style.setProperty('--tone', seatStatus.tone);
  }
}
window.fleet.onSeatStatus((status) => {
  seatStatus = status;
  showSeatStatus();
  renderOrderNote(); // the note is as tall as what it shows
});

function onNoteClick(slot, event) {
  const button = event.target.closest('button[data-action]');
  const held = slot.order;
  if (!button || !held) return;
  const { action, value, label } = button.dataset;
  if (action === 'fold') {
    const rows = slot.section.querySelector('#order-rows');
    rows.hidden = !rows.hidden;
    button.textContent = rows.hidden ? '▸' : '▾';
    button.setAttribute('aria-expanded', String(!rows.hidden));
    renderOrderNote();
  } else if (action === 'copy') {
    command('copy', undefined, value);
    flashButton(button);
  } else if (action === 'insert-note-value') {
    command('insertText', state.selectedId, value);
    flashButton(button);
  } else if (action === 'switch-holder') {
    const holder = profiles.find((p) => p.id === button.dataset.profileId);
    if (holder) {
      command('setProfile', state.selectedId, { profileId: holder.id, url: holder.url || null });
      flashButton(button);
    }
  } else if (action === 'open-event') {
    command('openOrderEvent', undefined, { url: value, orderId: held.order_id ?? held.id, event: orderEvent(held, true) });
  } else if (action === 'unpin') {
    pinnedOrders = pinnedOrders.filter((order) => String(order.id) !== String(held.id));
    renderOrderNote();
  } else if (action === 'refresh-order') {
    refreshOrder(held.id);
  } else if (action === 'confirm-order') {
    confirmOrder({ ...held, ...orderDetails.get(String(held.id))?.order });
  }
}

/** The Confirm button for an order, as in the portal: off while the order is flagged there. */
function confirmButton(order) {
  const button = Object.assign(document.createElement('button'), {
    type: 'button', className: 'confirm-btn', textContent: order.issue_note ? 'Flagged' : 'Confirm', disabled: Boolean(order.issue_note),
    title: order.issue_note ? `Flagged in the portal (${order.issue_note}). Clear the flag there first.` : 'Confirm this sale in Automatiq',
  });
  button.dataset.confirm = order.id;
  return button;
}

/**
 * Asks a yes/no question in TabSolo's own window (not the system popup): a title, optional facts, a line
 * of what happens, and Cancel as the safe default. Resolves true only for the yes button.
 */
let confirmAnswer = null;
let confirmInputMode = false;
function ask({ title, text = '', facts = [], yes = 'OK', danger = false }) {
  confirmAnswer?.(confirmInputMode ? null : false);
  confirmInputMode = false;
  $('#confirm-order-title').textContent = title;
  const list = $('#confirm-order-facts');
  list.replaceChildren(...facts.filter(([, v]) => v).flatMap(([k, v]) => [
    Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: String(v) }),
  ]));
  list.hidden = !list.childElementCount;
  $('#confirm-order-text').textContent = text;
  const input = $('#confirm-order-input');
  if (input) { input.hidden = true; input.value = ''; }
  const button = $('#confirm-order-yes');
  button.textContent = yes;
  button.classList.toggle('danger-yes', danger);
  button.disabled = true;
  setTimeout(() => { button.disabled = false; }, 600);
  setModal('#confirm-order-sheet', true);
  $('#confirm-order-cancel').focus();
  return new Promise((resolve) => { confirmAnswer = resolve; });
}

function askInput({ title, text = '', value = '', placeholder = '', yes = 'Save' }) {
  confirmAnswer?.(confirmInputMode ? null : false);
  confirmInputMode = true;
  $('#confirm-order-title').textContent = title;
  const list = $('#confirm-order-facts');
  list.replaceChildren();
  list.hidden = true;
  $('#confirm-order-text').textContent = text;
  const input = $('#confirm-order-input');
  input.hidden = false;
  input.value = value ?? '';
  input.placeholder = placeholder;
  const button = $('#confirm-order-yes');
  button.textContent = yes;
  button.classList.remove('danger-yes');
  button.disabled = false;
  setModal('#confirm-order-sheet', true);
  setTimeout(() => { input.focus(); input.select(); }, 0);
  return new Promise((resolve) => { confirmAnswer = resolve; });
}
function askConfirmOrder(order) {
  const mp = titleCase(order.marketplace || 'the marketplace');
  return ask({
    title: `Confirm order #${order.order_id}?`, yes: 'Confirm order',
    facts: [['Event', order.event_name], ['When', eventDate(order.occurs_at)], ['Seats', seatsOf(order)], ['Qty', order.quantity], ['Total', money(order.total)], ['Sold on', mp]],
    text: `This tells ${mp} the tickets will be delivered. It cannot be undone here.`,
  });
}
function answerConfirm(yes) {
  const answer = confirmAnswer;
  const wasInput = confirmInputMode;
  confirmAnswer = null;
  confirmInputMode = false;
  const val = $('#confirm-order-input')?.value ?? '';
  if ($('#confirm-order-input')) $('#confirm-order-input').hidden = true;
  setModal('#confirm-order-sheet', false);
  answer?.(wasInput ? (yes ? val : null) : yes);
}
$('#confirm-order-input')?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); answerConfirm(true); }
  else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); answerConfirm(false); }
});
$('#confirm-order-yes').addEventListener('click', () => answerConfirm(true));
$('#confirm-order-cancel').addEventListener('click', () => answerConfirm(false));
$('#confirm-order-sheet').addEventListener('click', (event) => { if (event.target === event.currentTarget) answerConfirm(false); });

async function confirmOrder(order) {
  if (!order || order.issue_note || !$('#confirm-order-sheet').hidden) return;
  if (!(await askConfirmOrder(order))) return;
  const result = await window.fleet.confirmOrder(order.id);
  if (result.error) return showNotice(result.error, 8000);
  const startedAt = orderTimes.get(String(order.id))?.startedAt;
  window.fleet.setOrderStatus(order.id, 'handled'); // confirmed is done: stops its clock
  showNotice(`Order #${order.order_id} confirmed${startedAt ? ` · bought in ${took(Date.now() - startedAt)}` : ''}.`);
  // Show the new status now, here and on the Orders screen, without waiting for the next refresh.
  refreshOrder(order.id);
  if (!$('#orders-sheet').hidden) loadOrders(true);
}

// The portal answered with new event links or flags: show them on what is open now.
window.fleet.onPortalFacts(() => {
  if (!$('#orders-sheet').hidden && !ordersKept()) loadOrders(true);
  for (const slot of noteSlots) if (slot.order && slot.shown) refreshOrder(slot.order.id);
});

// The order tools are for our own team for now: internal licenses, and development runs (no license).
window.fleet.getLicenseInfo().then(({ key, plan, dev }) => {
  if (plan !== 'internal' && key && !dev) return;
  for (const el of document.querySelectorAll('.orders-feature')) el.hidden = false;
  ordersAllowed = true;
  renderOrdersTab();
});

// ---------- The Orders page that is always there ----------

// With "Show the Orders tab" on, an Orders tab sits before the other tabs. Its page opens under the
// tab strip, so the tabs stay one click away, and main sends it the list every few seconds.
let ordersAllowed = false;
const ordersKept = () => ordersAllowed && updateInfo.settings.ordersPage === true;

function renderOrdersTab() {
  const tab = $('#orders-tab');
  const sheet = $('#orders-sheet');
  tab.hidden = !ordersKept();
  $('#orders-open').hidden = !ordersAllowed || !tab.hidden; // the tab replaces the toolbar button
  $('#orders-close').hidden = !tab.hidden;
  if (tab.hidden) $('#orders-live').textContent = '';
  const open = !tab.hidden && !sheet.hidden;
  tab.setAttribute('aria-selected', String(open));
  if (open) tab.classList.remove('attention');
  $('#tab-strip').classList.toggle('on-orders', open);
  // A new order's bar stays in reach on the Orders page: under the tabs, with the page starting below it.
  const bar = $('#order-ack');
  const over = open && !bar.hidden;
  const top = $('#tab-strip').getBoundingClientRect().bottom;
  bar.classList.toggle('over-orders', over);
  bar.style.top = over ? `${top}px` : '';
  sheet.style.top = tab.hidden ? '' : `${top + (over ? bar.offsetHeight : 0)}px`;
}
/** Going to a tab leaves the Orders page: it only stays over the tabs while it is the one chosen. */
function leaveOrdersPage() {
  if (ordersKept() && !$('#orders-sheet').hidden) setModal('#orders-sheet', false);
}
$('#orders-tab').addEventListener('click', () => openOrders());
// A new order that came while TabSolo was behind another window counts as seen once you are back on its page.
window.addEventListener('focus', renderOrdersTab);
$('#order-alarm-test').addEventListener('click', () => { soundAlarm(); window.fleet.testOrderAlarm(); });
tabsEl.addEventListener('click', (event) => {
  if (event.target.closest('.tab') && !event.target.closest('.close')) leaveOrdersPage();
});

// A tab's timer ended or it reached its watched address: three rising tones, unlike the order alarm.
window.fleet.onAlertSound(() => { if (updateInfo.settings.alertSound !== false) soundAlarm([784, 1047, 1319]); });

/** Short tones. Sound is an extra: a machine with no audio still gets the tab and the notification. */
function soundAlarm(pitches = [988, 1319, 988, 1319, 988, 1319]) {
  try {
    const audio = new AudioContext();
    // Six loud two-tone beeps, about two seconds: meant to be heard across a room.
    for (const [i, pitch] of pitches.entries()) {
      const tone = audio.createOscillator();
      const level = audio.createGain();
      const start = audio.currentTime + i * 0.3;
      tone.type = 'square';
      tone.frequency.value = pitch;
      level.gain.setValueAtTime(0.35, start);
      level.gain.setValueAtTime(0.35, start + 0.2);
      level.gain.exponentialRampToValueAtTime(0.001, start + 0.27);
      tone.connect(level).connect(audio.destination);
      tone.start(start);
      tone.stop(start + 0.27);
    }
    setTimeout(() => audio.close(), 2500);
  } catch {}
}

// A new order rings with every update (every 10 seconds) until someone answers it on the bar under
// the toolbar: Open event (that order's event page, in one click), Open orders, or Acknowledge.
// Opening the Orders page alone does not stop it; opening the order itself, from anywhere, does.
const unacknowledged = new Map(); // order id, as text -> order
const ACK_EVENT_BUTTONS = 3; // more new orders than this at once are opened from the Orders page

function renderOrderAck() {
  const bar = $('#order-ack');
  const orders = [...unacknowledged.values()];
  bar.hidden = orders.length === 0;
  if (orders.length) drawOrderAck(orders);
  // The Orders page marks the same orders, so the new ones stand out from the rest of the list.
  for (const row of document.querySelectorAll('#orders-table tbody tr')) row.classList.toggle('alarm', unacknowledged.has(row.dataset.id));
  renderOrdersTab(); // the bar goes over the Orders page, or lets the page back up
}
function drawOrderAck(orders) {
  const facts = (order) => `${order.event_name ?? ''}${order.section ? ` · Sec ${order.section}` : ''}${order.quantity ? ` · Qty ${order.quantity}` : ''}`;
  $('#order-ack-text').textContent = orders.length === 1
    ? `New order #${orders[0].order_id}: ${facts(orders[0])}`
    : `${orders.length} new orders: ${orders.map((order) => `#${order.order_id}`).join(', ')}`;
  $('#order-ack-events').replaceChildren(...orders.filter((order) => order.event_name).slice(0, ACK_EVENT_BUTTONS).map((order) => {
    const button = Object.assign(document.createElement('button'), {
      type: 'button', className: 'primary', textContent: orders.length === 1 ? 'Open event' : `Open #${order.order_id}`,
      title: `Go straight to the event for ${facts(order)}. The order stays on a note over the page.`,
    });
    button.dataset.id = order.id;
    return button;
  }));
}
function acknowledgeOrders() {
  unacknowledged.clear();
  renderOrderAck();
}
$('#order-ack-btn').addEventListener('click', acknowledgeOrders);
$('#order-ack-open').addEventListener('click', () => { acknowledgeOrders(); openOrders(); });
$('#order-ack-events').addEventListener('click', (event) => {
  const id = event.target.closest('button')?.dataset.id;
  if (!id) return;
  // The Orders list's record of it: a moment after the alarm it also has what the portal knows (the
  // event's own page, the account holding the tickets).
  // shortcut: pressed in the first second or two, before the portal has answered, it opens as an order
  // without them (a Ticketmaster search in the tab in front); wait for the portal here if that bites.
  openOrder(orderState.orders.find((order) => String(order.id) === id) ?? unacknowledged.get(id));
});

window.fleet.onOrdersLive((result) => {
  const liveness = $('#orders-live');
  liveness.textContent = result.status === 429
    ? `Paused a minute: Automatiq's limit (100 requests a minute, shared with the portal) was reached. Orders shown are from ${orderState.liveAt ?? 'earlier'}.`
    : result.error ? `Not live: ${result.error}` : `● Live · ${(orderState.liveAt = new Date().toLocaleTimeString())}`;
  liveness.classList.toggle('error', Boolean(result.error));
  // Draw only what changed (the minute keeps "5 min ago" moving): a redraw every few seconds would
  // take a click or a text selection away from under the pointer. A failed request leaves the last
  // list on screen; the line above says it is no longer live.
  const shown = JSON.stringify([result.error, result.orders, Math.floor(Date.now() / 60000)]);
  if ((shown !== orderState.shown || orderState.loading) && !(result.error && orderState.orders.length)) {
    orderState.shown = shown;
    showOrders(result);
  }
  if (result.fresh?.length) {
    if ($('#orders-sheet').hidden || !document.hasFocus()) $('#orders-tab').classList.add('attention');
    for (const id of result.fresh) unacknowledged.set(String(id), result.orders.find((order) => order.id === id));
    renderOrderAck();
  }
  if (unacknowledged.size && updateInfo.settings.orderAlarm !== false) soundAlarm();
  // The list is the fast signal for the side panel too: when it shows the panel's order changed, or
  // gone from the queue, the panel asks for that order now.
  if (!result.orders) return;
  for (const { order: held, shown } of noteSlots) {
    if (!held || !shown) continue;
    const known = orderDetails.get(String(held.id))?.order ?? held;
    const live = result.orders.find((order) => String(order.id) === String(held.id));
    if (live ? live.status !== known.status : NEEDS_ACTION.includes(known.status)) refreshOrder(held.id);
  }
});

const portalForm = $('#portal-form');
async function renderPortalSettings(info, note) {
  info ??= await window.fleet.getPortalSettings();
  portalForm.elements.url.value = info.url;
  portalForm.elements.key.value = '';
  portalForm.elements.key.placeholder = info.hasKey ? 'Saved — paste a new key to replace it' : 'The portal\'s EXTENSION_API_KEY';
  $('#portal-clear').hidden = !info.url;
  const status = $('#portal-status');
  status.classList.toggle('error', Boolean(info.error));
  status.classList.remove('ok');
  status.textContent = info.error ?? info.warning ?? note ?? (info.url && info.hasKey ? 'Connected to your portal.' : 'Not set up.');
}
async function savePortal(input, note) {
  const result = await window.fleet.savePortalSettings(input);
  if (result.error) {
    // Keep what was typed so it can be corrected.
    $('#portal-status').textContent = result.error;
    $('#portal-status').classList.add('error');
    return false;
  }
  await renderPortalSettings(result, note);
  return true;
}
const typedPortal = () => ({ url: portalForm.elements.url.value, key: portalForm.elements.key.value });
portalForm.addEventListener('submit', (event) => {
  event.preventDefault();
  savePortal(typedPortal(), 'Saved.');
});
$('#portal-clear').addEventListener('click', () => savePortal({ clear: true }, 'Disconnected.'));
$('#portal-test').addEventListener('click', async () => {
  // Save first so the test uses what's typed.
  if (!(await savePortal(typedPortal()))) return;
  const status = $('#portal-status');
  status.textContent = 'Testing…';
  const result = await window.fleet.testPortal();
  status.classList.add(result.error ? 'error' : 'ok');
  status.textContent = result.error ?? ['Connected — the portal accepted the key.', result.warning].filter(Boolean).join(' ');
});

// Ticketmaster Discovery key: the same save / test / remove form as the portal.
const discoveryForm = $('#discovery-form');
async function renderDiscoverySettings(info, note) {
  info ??= await window.fleet.getDiscoverySettings();
  discoveryForm.elements.key.value = '';
  discoveryForm.elements.key.placeholder = info.hasKey ? 'Saved — paste a new key to replace it' : 'Consumer key from developer.ticketmaster.com';
  $('#discovery-clear').hidden = !info.hasKey;
  const status = $('#discovery-status');
  status.classList.remove('error', 'ok');
  status.textContent = info.warning ?? note ?? (info.source === 'env' ? 'Using the key from .env.local.' : info.hasKey ? 'Orders open on their event page.' : 'Not set up: orders open the Ticketmaster search.');
}
discoveryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = discoveryForm.elements.key.value.trim();
  if (!key) return;
  renderDiscoverySettings(await window.fleet.saveDiscoverySettings({ key }), 'Saved.');
});
$('#discovery-clear').addEventListener('click', async () => renderDiscoverySettings(await window.fleet.saveDiscoverySettings({ clear: true }), 'Key removed.'));
$('#discovery-test').addEventListener('click', async () => {
  const key = discoveryForm.elements.key.value.trim();
  if (key) await renderDiscoverySettings(await window.fleet.saveDiscoverySettings({ key }));
  const status = $('#discovery-status');
  status.textContent = 'Testing…';
  const result = await window.fleet.testDiscovery();
  status.classList.add(result.error ? 'error' : 'ok');
  status.textContent = result.error ?? `Ticketmaster accepted the key${result.remaining ? ` (${result.remaining} lookups left today)` : ''}.`;
});

// ---------- Automatiq Sync: orders ----------

// The Orders screen shows just the newest invoiced orders — the sales still waiting to be filled.
// Orders that still need someone: the same three statuses the portal offers Confirm for. Confirmed, delivered and rejected orders are not listed.
const NEEDS_ACTION = ['invoiced', 'pending', 'problem'];
const OPEN_ORDERS = { status: NEEDS_ACTION.join(','), limit: 10, page: 1, orderBy: 'created_at', direction: 'desc' };
// Default filter: hide orders the rep has already handled, so the queue only shows actionable work.
const orderState = { orders: [], selected: null, loading: false, request: 0, filter: 'open', query: '' };
const titleCase = (text) => String(text ?? '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const shortDateTime = (value) => {
  if (!value) return '';
  const [date, time = ''] = String(value).split('T');
  return time ? `${date} ${time.slice(0, 5)}` : date;
};
const parseApiDate = (value) => (value ? new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`) : null);
// Event dates are local to the venue, so show them as written rather than converting time zones.
const eventDate = (value) => {
  if (!value) return '';
  const [date, time = ''] = String(value).split('T');
  const d = new Date(`${date}T00:00:00`);
  const day = Number.isNaN(d.getTime()) ? date : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  if (!time) return day;
  const [h, m] = time.split(':').map(Number);
  return `${day} · ${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const untilEvent = (value) => {
  if (!value) return '';
  const days = Math.round((new Date(`${String(value).slice(0, 10)}T00:00:00`) - new Date(new Date().toDateString())) / 864e5);
  if (Number.isNaN(days)) return '';
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  return days > 0 ? `In ${days} days` : `${-days} days ago`;
};
const relativeAge = (value) => {
  const d = parseApiDate(value);
  if (!d || Number.isNaN(d.getTime())) return shortDateTime(value);
  const minutes = Math.round((Date.now() - d.getTime()) / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const money = (value) => (value === null || value === undefined || value === '' ? '' : `$${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const seatsOf = (o) => [
  o.section && `Sec ${o.section}`,
  o.row && `Row ${o.row}`,
  o.low_seat && (o.high_seat && o.high_seat !== o.low_seat ? `Seats ${o.low_seat}–${o.high_seat}` : `Seat ${o.low_seat}`),
].filter(Boolean).join(' · ');

function statusPill(status) {
  return Object.assign(document.createElement('span'), { className: `status-pill s-${status ?? 'unknown'}`, textContent: titleCase(status ?? 'unknown') });
}

async function loadOrders(quiet = false) {
  const request = ++orderState.request;
  // A quiet refresh keeps the list on screen; only a refresh the user asked for shows the loading bar.
  if (!quiet) {
    orderState.loading = true;
    renderOrders();
  }
  const result = await window.fleet.listOrders(OPEN_ORDERS);
  if (request !== orderState.request) return; // a newer refresh replaced this one
  showOrders(result);
}
function showOrders(result) {
  orderState.loading = false;
  orderState.error = result.error ?? null;
  orderState.needsSetup = Boolean(result.needsSetup);
  orderState.orders = result.orders ?? [];
  for (const o of orderState.orders) if (o.localTimes) orderTimes.set(String(o.id), o.localTimes);
  const avg = result.buyTimes;
  if (avg) $('#orders-buytime').textContent = avg.count ? `Avg time to buy today: ${took(avg.average)} (${avg.count} order${avg.count === 1 ? '' : 's'})` : '';
  orderState.selected = orderState.orders.find((o) => o.id === orderState.selected?.id) ?? null;
  renderOrders();
}
// While the Orders screen is open it keeps itself current: a new sale appears within seconds.
// (With "Keep an Orders page" on, main already sends the list every few seconds.)
setInterval(() => {
  if (!ordersKept() && !$('#orders-sheet').hidden && !document.hidden && !orderState.loading) loadOrders(true);
}, 15000);

// Renders the status filter row at the top of the orders panel. Keeps the counts live so the rep
// sees "6 new" and "3 handled" instead of having to switch filters to find out.
function renderOrderFilterBar() {
  const bar = $('#orders-filter');
  if (!bar) return;
  const counts = { all: orderState.orders.length, open: 0, new: 0, working: 0, handled: 0 };
  for (const o of orderState.orders) {
    const s = o.localStatus ?? 'new';
    counts[s]++;
    if (s !== 'handled') counts.open++;
  }
  $('#orders-count').textContent = counts.open || '';
  const buttons = [
    { key: 'open', label: 'Open', count: counts.open },
    { key: 'new', label: 'New', count: counts.new },
    { key: 'working', label: 'Working', count: counts.working },
    { key: 'handled', label: 'Handled', count: counts.handled },
    { key: 'all', label: 'All', count: counts.all },
  ];
  bar.replaceChildren(...buttons.map((b) => {
    const btn = document.createElement('button');
    btn.className = `order-filter s-${b.key}${orderState.filter === b.key ? ' active' : ''}`;
    btn.textContent = `${b.label} ${b.count}`;
    btn.dataset.filter = b.key;
    return btn;
  }));
}

// Applies the orderState.filter (All / Open / New / Working / Handled) to the fetched list before
// rendering. 'Open' hides handled orders — the default so the queue only shows actionable work.
function visibleOrders() {
  const { orders, filter, query } = orderState;
  const base = filter === 'all' ? orders
    : filter === 'open' ? orders.filter((o) => (o.localStatus ?? 'new') !== 'handled')
    : orders.filter((o) => (o.localStatus ?? 'new') === filter);
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return base;
  return base.filter((o) => {
    const hay = [
      o.order_id, o.id, o.event_name, o.venue_name, o.city, o.state,
      o.section, o.row, o.low_seat, o.high_seat, o.marketplace, o.transfer_to_email,
      ...(o.accounts ?? []).map((a) => a.email),
    ].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

function renderOrders() {
  const { loading, error } = orderState;
  renderOrderFilterBar();
  const orders = visibleOrders();
  const tbody = $('#orders-table tbody');
  tbody.replaceChildren(...orders.map((o) => {
    const row = document.createElement('tr');
    row.dataset.id = o.id;
    row.classList.toggle('selected', o.id === orderState.selected?.id);
    row.classList.toggle('kb-focus', o.id === orderCursor);
    row.classList.toggle('alarm', unacknowledged.has(String(o.id)));
    row.classList.add(`order-${o.localStatus ?? 'new'}`);
    const cell = (text, className = '') => Object.assign(document.createElement('td'), { textContent: text ?? '', className });
    // Dedicated narrow cell for the status dot so it stays vertically centered with the row and
    // doesn't push the Ordered column's stack onto a second line.
    const dotCell = document.createElement('td');
    dotCell.className = 'order-dot-cell';
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = `order-dot s-${o.localStatus ?? 'new'}`;
    dot.title = `Status: ${titleCase(o.localStatus ?? 'new')} — click to cycle`;
    dot.dataset.statusToggle = o.id;
    dot.setAttribute('aria-label', `Status: ${o.localStatus ?? 'new'}`);
    dotCell.append(dot);
    const ordered = document.createElement('td');
    ordered.className = 'stack';
    ordered.append(
      Object.assign(document.createElement('strong'), { textContent: relativeAge(o.order_date) }),
      Object.assign(document.createElement('span'), { className: 'mono', textContent: `#${o.order_id ?? ''}` }),
      orderClock(orderTimes.get(String(o.id))),
    );
    const event = document.createElement('td');
    event.className = 'event';
    event.append(
      Object.assign(document.createElement('strong'), { textContent: o.event_name ?? '' }),
      Object.assign(document.createElement('span'), { textContent: [o.venue_name, [o.city, o.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ') }),
    );
    const when = document.createElement('td');
    when.className = 'stack';
    when.append(
      Object.assign(document.createElement('strong'), { textContent: eventDate(o.occurs_at) }),
      Object.assign(document.createElement('span'), { textContent: untilEvent(o.occurs_at) }),
    );
    const action = document.createElement('td');
    const holder = profileHolding(o);
    row.title = `Click to ${directURLOf(o) ? 'open the event page' : `search “${o.event_name ?? ''}” on Ticketmaster`}${holder ? `, signed in as ${holder.profile}, which holds tickets to it` : ''}. The order stays pinned beside it.`;
    if (holder) event.append(Object.assign(document.createElement('span'), { className: 'holder-tag', textContent: `as ${holder.profile}` }));
    const done = Object.assign(document.createElement('button'), {
      className: 'order-handled-btn',
      textContent: o.localStatus === 'handled' ? '↩︎ Reopen' : '✓ Done',
      title: o.localStatus === 'handled' ? 'Mark this order as new again' : 'Mark this order as handled',
    });
    done.dataset.markHandled = o.id;
    const link = Object.assign(document.createElement('button'), { className: 'order-handled-btn', textContent: '⧉ Link', title: `Copy the event link: ${directURLOf(o)}` });
    if (directURLOf(o)) link.dataset.copyLink = directURLOf(o);
    else link.style.visibility = 'hidden'; // keeps the buttons in line row to row
    action.className = 'order-actions';
    action.append(link, confirmButton(o), done);
    const marketplace = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = `marketplace-pill mp-${(o.marketplace || 'unknown').replace(/[^a-z0-9_]/gi, '-').toLowerCase()}`;
    pill.textContent = titleCase(o.marketplace || 'unknown');
    marketplace.append(pill);
    // A problem order looks like any other row otherwise.
    if (o.status && o.status !== 'invoiced') marketplace.append(' ', statusPill(o.status));
    if (inventoryKind(o)) marketplace.append(' ', kindBadge(o));
    row.append(
      dotCell, ordered, event, when, cell(seatsOf(o)), cell(o.quantity, 'num'), cell(money(o.total), 'num'),
      marketplace, action,
    );
    return row;
  }));
  const empty = $('#orders-empty');
  empty.hidden = orders.length > 0 && !error;
  empty.classList.toggle('error', Boolean(error));
  empty.replaceChildren();
  if (error) {
    empty.append(Object.assign(document.createElement('p'), { textContent: error }));
    if (orderState.needsSetup || /Company ID|API token/.test(error)) {
      const open = Object.assign(document.createElement('button'), { className: 'primary-soft', textContent: 'Open Settings' });
      open.addEventListener('click', () => { setModal('#orders-sheet', false); openSettings(); });
      empty.append(open);
    }
  } else if (loading && orders.length === 0) empty.textContent = 'Loading orders…';
  else if (!loading && orders.length === 0) {
    // Distinguish "nothing fetched" from "nothing under the current filter" — the latter read like
    // the fetch came back empty.
    empty.textContent = orderState.orders.length > 0
      ? 'No orders in this view — try another filter.'
      : 'No invoiced or problem orders right now.';
  }
  $('#orders-table').classList.toggle('loading', loading);
  $('#orders-refresh').disabled = loading;
  $('#orders-loadbar').hidden = !loading;
  renderOrderDetail();
}

function renderOrderDetail() {
  const panel = $('#order-detail');
  const order = orderState.selected;
  panel.hidden = !order;
  if (!order) return;
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  const head = el('header');
  head.append(el('h3', { textContent: order.event_name ?? `Order ${order.order_id}` }), el('button', { className: 'icon', textContent: '×', title: 'Close details', id: 'order-detail-close' }));
  const meta = el('div', { className: 'detail-meta' });
  meta.append(statusPill(order.status), kindBadge(order), el('span', { textContent: `${titleCase(order.marketplace)} · #${order.order_id}` }));
  panel.replaceChildren(head, meta, el('p', { className: 'detail-when', textContent: [eventDate(order.occurs_at), untilEvent(order.occurs_at)].filter(Boolean).join(' — ') }));
  if (order.issue_note) panel.append(el('p', { className: 'order-issue', textContent: `Flagged: ${order.issue_note}` }));

  // The event page: open it, or copy its link.
  const url = directURLOf(order);
  const actions = el('div', { className: 'detail-actions' });
  if (url) {
    const open = el('button', { className: 'primary', textContent: 'Open event' });
    open.dataset.openDirect = order.id;
    const copy = el('button', { textContent: '⧉ Copy link', title: url });
    copy.dataset.copy = url;
    copy.dataset.label = 'event link';
    actions.append(open, copy);
  }
  const search = el('button', { textContent: url ? 'Search' : 'Search on Ticketmaster', disabled: !order.event_name, title: `Search “${order.event_name ?? ''}” on Ticketmaster` });
  search.dataset.search = order.id;
  actions.append(search);
  panel.append(actions);
  if (url) panel.append(el('p', { className: 'detail-link', textContent: url }));

  // Only what filling the order needs.
  const rows = [
    ['Order #', order.order_id], ['Section', order.section], ['Row', order.row], ['Seats', seatText(order)], ['Qty', order.quantity],
    ['Total', money(order.total)], ['In hand', order.in_hand], ['Problem', order.error_reason && titleCase(order.error_reason)],
  ].filter(([, value]) => filled(value));
  const list = el('dl');
  for (const [label, value] of rows) {
    const dd = el('dd');
    const copy = el('button', { className: 'pd-btn', textContent: '⧉', title: `Copy ${label}` });
    copy.dataset.copy = value;
    copy.dataset.label = label;
    dd.append(el('span', { textContent: String(value) }), copy);
    list.append(el('dt', { textContent: label }), dd);
  }
  panel.append(list);
  if (NEEDS_ACTION.includes(order.status)) panel.append(Object.assign(confirmButton(order), { className: 'confirm-btn detail-confirm' }));
}

async function openOrders() {
  orderCursor = null;
  setModal('#orders-sheet', true);
  if (document.activeElement === $('#orders-search')) $('#orders-search').blur();
  $('#orders-close')?.focus();
  await loadOrders();
}

$('#orders-open').addEventListener('click', openOrders);
$('#orders-search')?.addEventListener('input', (event) => {
  orderState.query = event.target.value;
  renderOrders();
});
$('#orders-search')?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && $('#orders-search').value) {
    event.preventDefault();
    event.stopPropagation();
    $('#orders-search').value = '';
    orderState.query = '';
    renderOrders();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    $('#orders-search').blur();
    const first = visibleOrders()[0];
    if (first) { orderCursor = first.id; renderOrders(); }
  }
});
let orderCursor = null;
document.addEventListener('keydown', (event) => {
  if ($('#orders-sheet').hidden || !$('#confirm-order-sheet').hidden || event.metaKey || event.ctrlKey || event.altKey || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
  if (event.key === '/') {
    event.preventDefault();
    $('#orders-search')?.focus();
    $('#orders-search')?.select();
    return;
  }
  const orders = visibleOrders();
  const at = orders.findIndex((o) => o.id === orderCursor);
  const current = orders[at];
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    orderCursor = orders[Math.max(0, Math.min(orders.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.id ?? null;
    renderOrders();
    $('#orders-table tbody tr.kb-focus')?.scrollIntoView({ block: 'nearest' });
  } else if (event.key === 'Enter' && current) openOrder(current);
  else if (event.key === ' ' && current) {
    orderState.selected = orderState.selected?.id === current.id ? null : current;
    renderOrders();
  } else if (event.key.toLowerCase() === 'h' && current) {
    const next = current.localStatus === 'handled' ? 'new' : 'handled';
    window.fleet.setOrderStatus(current.id, next).then(() => { current.localStatus = next; renderOrders(); }).catch(() => {});
  } else if (event.key.toLowerCase() === 'c' && current && directURLOf(current)) {
    command('copy', undefined, directURLOf(current));
    showNotice('Copied the event link.');
  } else return;
  event.preventDefault();
});
window.fleet.onOpenOrders(openOrders);
$('#orders-close').addEventListener('click', () => setModal('#orders-sheet', false));
$('#orders-refresh').addEventListener('click', () => loadOrders());
$('#orders-table tbody').addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-id]');
  if (!row) return;
  // The whole row opens the order: its event page, with the order pinned on the note until its × is pressed.
  openOrder(orderState.orders.find((o) => String(o.id) === row.dataset.id));
});
/** The order's own event page when known: the portal's Ticketmaster link, or one Automatiq sent. */
function directURLOf(order) {
  const url = order.event_url || order.primary_marketplace_url || order.ticket_url || '';
  return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * The profile for an account that holds tickets to the order's event, as the portal lists them:
 * an account with tickets in the order's own section first, then the one with the most tickets.
 */
function profileHolding(order) {
  const inSection = (account) => (account.sections ?? []).some((section) => String(section).toLowerCase() === String(order.section ?? '').toLowerCase());
  const accounts = [...(order.accounts ?? [])].sort((a, b) => Number(inSection(b)) - Number(inSection(a)));
  for (const account of accounts) {
    const email = String(account.email ?? '').trim().toLowerCase();
    const profile = email && profiles.find((p) => String(p.email ?? '').trim().toLowerCase() === email);
    if (profile) return profile;
  }
  return null;
}

/**
 * Opens the order's event page (a Ticketmaster search when the page isn't known) in a new tab that
 * carries the order. With a profile for the account holding the tickets, the tab opens signed in as
 * it at once; otherwise it asks which profile to use.
 */
function openOrder(order) {
  if (!order?.event_name) return;
  // Opening a new order answers its alarm.
  if (unacknowledged.delete(String(order.id))) renderOrderAck();
  // The order stays pinned on a note of its own over every tab, whichever tab it is worked in, beside
  // the notes of the orders opened before it.
  if (!isPinned(order.id)) pinnedOrders.push(order);
  startOrderClock(order);
  setModal('#orders-sheet', false);
  const holder = profileHolding(order);
  if (holder) {
    setPanelOpen(true);
    runEventSearch(orderEvent(order, true), holder);
  } else {
    // Nobody to sign in as: no question, it opens in the tab in front, with that tab's account.
    command('openOrderEvent', undefined, { url: directURLOf(order) ?? `https://www.ticketmaster.com/search?q=${encodeURIComponent(order.event_name)}`, orderId: order.order_id ?? order.id, event: orderEvent(order, true) });
  }
  renderOrderNote();
}

const orderEvent = (order, direct) => ({
  eventName: order.event_name, venueName: order.venue_name, city: order.city, occursAt: order.occurs_at,
  section: order.section, row: order.row, quantity: order.quantity, orderId: order.order_id, marketplace: order.marketplace,
  lowSeat: order.low_seat, highSeat: order.high_seat, id: order.id, order,
  ...(direct && { event_url: directURLOf(order) }),
});

/** Asks for a profile, then opens the order's event in a new tab that carries the order: `direct` goes straight to its event page, otherwise a Ticketmaster search. */
function searchOrderEvent(order, direct = false) {
  if (!order?.event_name) return;
  setModal('#orders-sheet', false);
  const event = orderEvent(order, direct);
  if (profiles.length === 0) return runEventSearch(event, null);
  togglePicker(false);
  pendingSearch = event;
  $('#picker-search-event').textContent = `${event.eventName} — ${eventDate(event.occursAt)}`;
  setPanelOpen(true);
  togglePicker(true);
}

function runEventSearch(event, profile) {
  pendingSearch = null;
  $('#picker-search-context').hidden = true;
  command('searchEvent', undefined, { ...event, profileId: profile?.id ?? null });
  showNotice(`${event.event_url ? 'Opening' : 'Searching Ticketmaster for'} “${event.eventName}” on ${eventDate(event.occursAt)}${profile ? ` as ${profile.profile}` : ''}. The order is on a note over the page: drag it by its title.`);
}
$('#picker-search-noprofile').addEventListener('click', (event) => {
  event.stopPropagation();
  const search = pendingSearch;
  pendingSearch = null;
  togglePicker(false);
  if (search) runEventSearch(search, null);
});
document.querySelector('#orders-sheet').addEventListener('click', async (event) => {
  // Filter chip clicked → switch the view.
  const filter = event.target.closest('[data-filter]')?.dataset.filter;
  if (filter) {
    event.stopPropagation();
    orderState.filter = filter;
    renderOrders();
    return;
  }
  // Status dot clicked → cycle new → working → handled → new.
  const toggleId = event.target.closest('[data-status-toggle]')?.dataset.statusToggle;
  if (toggleId) {
    event.stopPropagation();
    const current = orderState.orders.find((o) => String(o.id) === toggleId)?.localStatus ?? 'new';
    const next = current === 'new' ? 'working' : current === 'working' ? 'handled' : 'new';
    try {
      await window.fleet.setOrderStatus(toggleId, next);
      const o = orderState.orders.find((o) => String(o.id) === toggleId);
      if (o) o.localStatus = next; // only after it persisted
    } catch { showNotice('Could not update the order status.'); }
    renderOrders();
    return;
  }
  // Mark handled button → one-shot toggle to handled (or back to new if already handled).
  const handledId = event.target.closest('[data-mark-handled]')?.dataset.markHandled;
  if (handledId) {
    event.stopPropagation();
    const o = orderState.orders.find((o) => String(o.id) === handledId);
    const next = o?.localStatus === 'handled' ? 'new' : 'handled';
    try {
      await window.fleet.setOrderStatus(handledId, next);
      if (o) o.localStatus = next; // only after it persisted
    } catch { showNotice('Could not update the order status.'); }
    renderOrders();
    return;
  }
  const link = event.target.closest('[data-copy-link]');
  if (link) {
    event.stopPropagation();
    command('copy', undefined, link.dataset.copyLink);
    link.textContent = '✓ Copied'; // notices sit under this page, so the button says it
    setTimeout(() => { link.textContent = '⧉ Link'; }, 1200);
    return;
  }
  const confirmId = event.target.closest('[data-confirm]')?.dataset.confirm;
  if (confirmId) {
    event.stopPropagation();
    confirmOrder(orderState.orders.find((o) => String(o.id) === confirmId));
    return;
  }
  const openId = event.target.closest('[data-open]')?.dataset.open;
  if (openId) {
    event.stopPropagation();
    openOrder(orderState.orders.find((o) => String(o.id) === openId));
    return;
  }
  // "Search event on Ticketmaster" in the details: always a search, even when the event page is known.
  const id = event.target.closest('[data-search]')?.dataset.search;
  if (!id) return;
  event.stopPropagation();
  searchOrderEvent(orderState.orders.find((o) => String(o.id) === id));
}, true);
// When the main process bumps a status (e.g. the Search button or auto-open watcher), the Orders
// panel updates even if it was already rendered.
window.fleet.onOrderStatusChanged?.(({ id, status, times }) => {
  if (times) orderTimes.set(String(id), times);
  renderOrderNote();
  const o = orderState.orders.find((o) => String(o.id) === String(id));
  if (!o) return;
  o.localStatus = status;
  renderOrders();
});

$('#order-detail').addEventListener('click', (event) => {
  if (event.target.id === 'order-detail-close') {
    orderState.selected = null;
    renderOrders();
    return;
  }
  if (event.target.dataset.copy !== undefined) {
    const button = event.target;
    command('copy', undefined, button.dataset.copy);
    // Notices sit under this page, so the button itself says it worked.
    const label = button.textContent;
    button.textContent = '✓';
    if (label.length > 2) button.textContent = '✓ Copied';
    setTimeout(() => { button.textContent = label; }, 1200);
    return;
  }
  // "Open event on <site>" button: route through the existing search flow so profile picker and
  // seat-match payload attach, but with the direct URL instead of the TM search URL.
  const directId = event.target.dataset.openDirect;
  if (directId) {
    const order = orderState.orders.find((o) => String(o.id) === directId);
    if (order) openOrder(order);
  }
});

// ---------- Group dialog ----------

// The group is picked on the start screen and locked for the session. This dialog shows it, renames
// groups, and restarts TabSolo to change group. Only a session without a group can choose one here.
const groupDialog = { renaming: null };

function openGroupDialog() {
  groupDialog.renaming = null;
  renderGroupDialog();
  setModal('#group-sheet', true);
}

function renderGroupDialog() {
  const active = activeGroupInfo();
  $('#group-intro').textContent = active
    ? `This session works in ${active.name}: only its accounts can be used in tabs.`
    : 'Choose the group of accounts to work in. It stays the same until TabSolo restarts.';
  $('#group-list').replaceChildren(...(state.groups ?? []).map((g) => {
    const item = document.createElement('li');
    item.dataset.group = g.key;
    item.style.setProperty('--group-color', g.color);
    item.classList.toggle('current', g.key === state.activeGroup);
    if (groupDialog.renaming === g.key) {
      const input = Object.assign(document.createElement('input'), { type: 'text', value: g.name, maxLength: 40, className: 'group-rename-input' });
      const save = Object.assign(document.createElement('button'), { type: 'button', className: 'primary-soft', textContent: 'Save' });
      save.dataset.action = 'save-name';
      const cancel = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Cancel' });
      cancel.dataset.action = 'cancel-rename';
      item.append(Object.assign(document.createElement('span'), { className: 'group-dot' }), input, save, cancel);
      setTimeout(() => input.select(), 0);
      return item;
    }
    const text = document.createElement('div');
    text.className = 'group-row-text';
    text.append(
      Object.assign(document.createElement('strong'), { textContent: g.name }),
      Object.assign(document.createElement('span'), {
        textContent: `${g.count} account${g.count === 1 ? '' : 's'}${g.name !== (g.key || 'Ungrouped') ? ` · sheet: ${g.key || 'no group'}` : ''}`,
      }),
    );
    const rename = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: 'Rename' });
    rename.dataset.action = 'rename';
    item.append(Object.assign(document.createElement('span'), { className: 'group-dot' }), text, rename);
    if (g.key === state.activeGroup) {
      item.append(Object.assign(document.createElement('span'), { className: 'group-current-tag', textContent: '🔒 This session' }));
    } else if (!active) {
      const use = Object.assign(document.createElement('button'), { type: 'button', className: 'primary-soft', textContent: 'Use this group' });
      use.dataset.action = 'choose';
      item.append(use);
    }
    return item;
  }));
  $('#group-locked-note').hidden = !active || (state.groups?.length ?? 0) < 2;
  if (active) $('.locked-name').textContent = active.name;
}

async function chooseGroup(key) {
  const result = await window.fleet.switchGroup({ group: key });
  if (result.error) return showNotice(result.error);
  setModal('#group-sheet', false);
  showNotice(`Working in ${groupNameOf(key)} for this session.`);
}

$('#group-badge').addEventListener('click', openGroupDialog);
$('#group-close').addEventListener('click', () => setModal('#group-sheet', false));
$('#group-list').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  const key = event.target.closest('li[data-group]')?.dataset.group;
  if (!button || key === undefined) return;
  const action = button.dataset.action;
  if (action === 'choose') chooseGroup(key);
  else if (action === 'rename') { groupDialog.renaming = key; renderGroupDialog(); }
  else if (action === 'cancel-rename') { groupDialog.renaming = null; renderGroupDialog(); }
  else if (action === 'save-name') {
    const name = event.target.closest('li').querySelector('.group-rename-input').value;
    const result = await window.fleet.renameGroup({ group: key, name });
    if (result?.error) return showNotice(result.error);
    groupDialog.renaming = null;
    renderGroupDialog();
  }
});
$('#group-list').addEventListener('keydown', (event) => {
  if (!event.target.matches('.group-rename-input')) return;
  if (event.key === 'Enter') { event.preventDefault(); event.target.closest('li').querySelector('[data-action="save-name"]').click(); }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); groupDialog.renaming = null; renderGroupDialog(); }
});
$('#group-restart').addEventListener('click', async () => {
  if (await ask({ title: 'Restart to choose another group?', text: 'All tabs close. Accounts stay signed in and come back when you work in their group again.', yes: 'Restart' })) {
    window.fleet.restartForGroup();
  }
});

// Start screen: with several groups the user picks one before launching.
function renderLaunchGroups() {
  const groups = state.groups ?? [];
  const fieldset = $('#launch-group');
  fieldset.hidden = groups.length < 2;
  if (fieldset.hidden) return;
  const list = $('#launch-group-list');
  const chosen = list.querySelector('input:checked')?.value;
  const key = JSON.stringify(groups.map((g) => [g.key, g.name, g.count, g.color]).concat([state.activeGroup]));
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren(...groups.map((g) => {
    const label = document.createElement('label');
    label.className = 'launch-group';
    label.style.setProperty('--group-color', g.color);
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'group', value: g.key, checked: g.key === chosen });
    const text = document.createElement('span');
    text.append(
      Object.assign(document.createElement('span'), { className: 'group-dot' }),
      Object.assign(document.createElement('strong'), { textContent: g.name }),
      Object.assign(document.createElement('small'), { textContent: `${g.count} account${g.count === 1 ? '' : 's'}${g.key === state.activeGroup ? ' · last used' : ''}` }),
    );
    label.append(input, text);
    return label;
  }));
}

async function runAutoLogin(tabId = state.selectedId, triggerBtn = null) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab?.profileId) {
    setPanelOpen(true);
    togglePicker(true);
    showNotice('Pick an account for this tab, then run Quick login.');
    return;
  }
  showNotice(`Signing in as ${tab.profileName || 'account'}…`);
  const result = await window.fleet.invoke('autoLogin', tabId, 0);
  if (!result) return;
  if (result.error) showNotice(result.error);
  else {
    if (triggerBtn) flashButton(triggerBtn, '✓ Submitted', 1500);
    if (result.otpFilled) showNotice(`Signed in and filled OTP (${result.otpFilled} field).`);
    else showNotice(`Filled ${result.filled} field(s) → ${result.submitted}.`);
  }
}

$('#quick-login-btn')?.addEventListener('click', (event) => {
  const ids = selectedTabIds();
  if (multi.size > 0 && ids.length > 1) {
    runBulkShortcut('autoLogin');
    flashButton(event.currentTarget, `✓ ${ids.length} tabs`, 1400);
    return;
  }
  runAutoLogin(state.selectedId, event.currentTarget);
});

$('#profile-details').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const profile = profiles.find((p) => p.id === selectedTab()?.profileId);
  if (!profile) return;
  const { action } = button.dataset;
  if (action === 'copy') {
    if (event.shiftKey) {
      command('insertText', state.selectedId, button.dataset.value);
      flashButton(button);
      return;
    }
    command('copy', undefined, button.dataset.value);
    flashButton(button);
  } else if (action === 'copy-secret') {
    const result = await window.fleet.invoke('copySecret', state.selectedId, button.dataset.field);
    if (result?.error) showNotice(result.error);
    else flashButton(button);
  } else if (action === 'fetch-otp') {
    button.disabled = true;
    try {
      const result = await window.fleet.invoke('watchOTP', state.selectedId);
      if (result?.code) {
        const t = selectedTab();
        otpCodes.set(profile.id, result.code);
        otpCodeOrigin.set(profile.id, { tabId: t?.id, url: t?.url ?? '', at: Date.now() });
        renderPanel();
        showNotice(result.error || `OTP ${result.code} filled in.`);
      } else if (result?.error) showNotice(result.error);
    } finally {
      button.disabled = false;
    }
  } else if (action === 'autofill') runAutofill(button);
  else if (action === 'autofill-submit') runFillNext(button);
  else if (action === 'menu') openProfileMenu(profile, button);
});
$('#profile-empty').addEventListener('click', (event) => {
  const action = event.target.dataset.action;
  if (action === 'import') $('#profile-import').click();
  else if (action === 'new') openEditor(null);
});

// Profile picker: opens the search/list under the trigger. Closes when a profile is picked, when
// Esc is pressed, or on outside click.
const pickerBtn = $('#profile-picker-btn');
const pickerMenu = $('#profile-picker-menu');
function togglePicker(force) {
  const open = force === undefined ? pickerMenu.hidden : force;
  pickerMenu.hidden = !open;
  if (!open && pendingSearch) {
    pendingSearch = null; // closed without picking: the search is cancelled
    showNotice('Search cancelled.');
  }
  $('#picker-search-context').hidden = !pendingSearch;
  pickerBtn.setAttribute('aria-expanded', String(open));
  $('#profile-search').setAttribute('aria-expanded', String(open));
  if (!open) $('#profile-search').removeAttribute('aria-activedescendant');
  if (open) {
    renderPickerList();
    $('#profile-search').focus();
    $('#profile-search').select();
  }
}
pickerBtn.addEventListener('click', () => {
  // Opening the picker by hand is a profile assignment, not a continuation of an abandoned order
  // search — drop any stale pendingSearch so clicking a profile assigns it instead of re-searching.
  if (pickerMenu.hidden) pendingSearch = null;
  togglePicker();
});
document.addEventListener('click', (event) => {
  if (pickerMenu.hidden || event.target.closest('.profile-picker')) return;
  // An incidental outside click (e.g. clicking the address bar) just hides the menu. It must NOT
  // throw away a pending order-search — reopening the picker continues it. Esc / the no-profile
  // button stay the explicit cancel.
  if (pendingSearch) {
    pickerMenu.hidden = true;
    pickerBtn.setAttribute('aria-expanded', 'false');
  } else {
    togglePicker(false);
  }
// On the way down, before the clicked button acts: a button outside the picker that opens it ("Open
// event" in an order's details, the favorites' +N) would otherwise have it closed again by its own click.
}, true);

/** Keyboard: arrow up/down moves selection in the picker list; Enter picks it; Esc closes. */
function pickerKeyNav(delta) {
  const items = [...$('#profile-results').querySelectorAll('li[data-id]')];
  if (items.length === 0) return;
  const current = items.findIndex((li) => li.classList.contains('kb-focus'));
  const next = Math.max(0, Math.min(items.length - 1, (current === -1 ? 0 : current + delta)));
  items.forEach((li, i) => li.classList.toggle('kb-focus', i === next));
  items[next].scrollIntoView({ block: 'nearest' });
  $('#profile-search').setAttribute('aria-activedescendant', items[next].id || ''); // tell AT which option is highlighted
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !pickerMenu.hidden) { event.preventDefault(); togglePicker(false); pickerBtn.focus(); return; }
  if (pickerMenu.hidden) return;
  if (event.key === 'ArrowDown') { event.preventDefault(); pickerKeyNav(1); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); pickerKeyNav(-1); }
  else if (event.key === 'Enter') {
    const focused = $('#profile-results').querySelector('li.kb-focus');
    if (focused) { event.preventDefault(); focused.click(); }
  }
});
// "⋯" manage menu next to the picker: profile import/export, bulk assign, theme, help.
const manageMenu = $('#manage-menu');
const manageBtn = $('#manage-menu-btn');
manageMenu.querySelectorAll('button').forEach((b) => b.setAttribute('role', 'menuitem')); // role=menu needs menuitem children
function toggleManageMenu(force) {
  const open = force === undefined ? manageMenu.hidden : force;
  manageMenu.hidden = !open;
  manageBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    const rect = manageBtn.getBoundingClientRect();
    manageMenu.style.top = `${rect.bottom + 4}px`;
    manageMenu.style.left = `${Math.max(8, rect.right - 220)}px`;
  }
}
manageBtn.addEventListener('click', () => toggleManageMenu());
manageMenu.addEventListener('click', (event) => {
  if (event.target.closest('button')) toggleManageMenu(false);
});
document.addEventListener('click', (event) => {
  if (!manageMenu.hidden && !event.target.closest('#manage-menu') && !event.target.closest('#manage-menu-btn')) toggleManageMenu(false);
});

// Bulk assign: a checklist of every profile, handed out to tabs in order.
function renderBulkList() {
  $('#bulk-list').replaceChildren(...activeProfiles().map((p) => {
    const item = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'check';
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: checkedProfiles.has(p.id) });
    box.dataset.id = p.id;
    label.append(box, Object.assign(document.createElement('span'), { textContent: p.email ? `${p.profile} · ${p.email}` : p.profile }));
    const status = accountStatus(p.id, null);
    item.append(label, Object.assign(document.createElement('span'), { className: `account-status s-${status.kind}`, textContent: status.short, title: status.text }));
    return item;
  }));
}

function openBulkAssign() {
  checkedProfiles.clear();
  const active = activeGroupInfo();
  $('#bulk-group-name').textContent = active ? `Accounts in ${active.name}` : 'Choose a group first.';
  renderBulkList();
  $('#profile-bulk').hidden = false;
  setProfileMode('bulk');
}
$('#bulk-select-all').addEventListener('click', () => {
  for (const box of $('#bulk-list').querySelectorAll('input[type="checkbox"]')) {
    box.checked = true;
    checkedProfiles.add(box.dataset.id);
  }
});
function closeBulkAssign() {
  $('#profile-bulk').hidden = true;
  setProfileMode('list');
}
$('#profile-bulk-open').addEventListener('click', openBulkAssign);
$('#profile-login-all')?.addEventListener('click', () => {
  const targetTabs = state.tabs.filter((t) => t.profileId);
  if (targetTabs.length === 0) return showNotice('Assign accounts to open tabs first.');
  showNotice(`Quick login running on ${targetTabs.length} tab${targetTabs.length === 1 ? '' : 's'}…`);
  for (const t of targetTabs) window.fleet.invoke('autoLogin', t.id, 0);
});
$('#profile-check-health')?.addEventListener('click', async () => {
  showNotice('Checking account logins…');
  const { results = [] } = (await window.fleet.checkAccountHealth()) ?? {};
  const inCount = results.filter((r) => r.status === 'in').length;
  const outCount = results.filter((r) => r.status === 'out').length;
  showNotice(`Logged in: ${inCount} · Logged out: ${outCount} · Unknown: ${results.length - inCount - outCount}`);
});
$('#profile-bulk-cancel').addEventListener('click', closeBulkAssign);
$('#bulk-list').addEventListener('change', (event) => {
  const id = event.target.dataset.id;
  if (!id) return;
  if (event.target.checked) checkedProfiles.add(id);
  else checkedProfiles.delete(id);
});
$('#profile-import').addEventListener('click', async () => {
  showNotice(describeImport(await window.fleet.importProfilesFile()));
});
$('#profile-export').addEventListener('click', async () => {
  const result = await window.fleet.exportProfilesFile();
  if (result?.canceled) return;
  if (result?.error) return showNotice(result.error);
  showNotice(`Exported ${result.exported} profile(s) to:\n${result.path}\nSecrets (card numbers, CVVs, passwords, keys) are stripped — fill them back in before re-importing.`);
});
window.fleet.onProfilesImported((result) => showNotice(describeImport(result)));
window.fleet.onProfilesChanged(refreshProfiles);
$('#profile-assign-all').addEventListener('click', async () => {
  const ordered = profiles.filter((p) => checkedProfiles.has(p.id)).map((p) => p.id);
  if (ordered.length === 0) return showNotice('Tick at least one profile first.');
  await window.fleet.invoke('assignProfiles', undefined, { profileIds: ordered, repeat: $('#profile-repeat').checked });
  showNotice(`Assigned ${ordered.length} profile(s) across tabs.`);
  closeBulkAssign();
});
$('#profile-delete-all').addEventListener('click', async () => {
  if (!(await ask({ title: `Delete all ${profiles.length} profiles?`, text: "Every saved profile and its logins are deleted. This can't be undone.", yes: 'Delete all', danger: true }))) return;
  await window.fleet.deleteProfiles(null);
});
// ---------- Profile editor ----------

const editor = $('#profile-editor');
// What's being edited: saved cards are referenced by index (the window never has their numbers).
let editing = null; // { id, savedCards, keepCards: Set<number>, newCards: [] }
let editorDirty = false; // set by user typing; guards against discarding unsaved edits
editor.addEventListener('input', () => { editorDirty = true; });

// Provider picker: drop the chosen OTP resolver's format into the resolvers box, then reset.
editor.querySelector('#otp-provider-picker')?.addEventListener('change', (event) => {
  const tmpl = event.target.value;
  if (!tmpl) return;
  const box = editor.elements.resolversText;
  const line = `Site:Ticketmaster → ${tmpl}`;
  box.value = box.value.trim() ? `${box.value.replace(/\s*$/, '')}\n${line}` : line;
  editorDirty = true;
  event.target.value = '';
  box.focus();
});

// Which section of the profile UI is in view: the list, the editor, or the Google Sheet form.
// Hides the siblings via CSS so the panel stays focused on one thing at a time.
function setProfileMode(mode) {
  $('#profile-section').dataset.mode = mode;
}

function openEditor(profile = null) {
  editor.reset();
  sheetForm.hidden = true;
  editing = { id: profile?.id ?? null, savedCards: profile?.cards ?? [], keepCards: new Set((profile?.cards ?? []).map((_, i) => i)), newCards: [] };
  $('#editor-title').textContent = profile ? `Edit ${profile.profile}` : 'New profile';
  for (const key of ['profile', 'group', 'site', 'name', 'email', 'phone', 'smsNumber', 'address1', 'address2', 'city', 'state', 'zip', 'country', 'passwordUrl', 'otpUrl', 'url', 'dob', 'buyer', 'notes']) {
    editor.elements[key].value = profile?.[key] ?? '';
  }
  // A new profile goes into the group being worked in, so it can be used straight away.
  if (!profile && state.activeGroup) editor.elements.group.value = state.activeGroup;
  editor.elements.favorite.checked = Boolean(profile?.favorite);
  editor.elements.resolversText.value = (profile?.resolvers ?? []).map((col) => {
    const entries = col.entries.map((e) => `${e.field}=${e.resolver}`).join(', ');
    return `Site:${col.site} → ${entries}`;
  }).join('\n');
  editor.elements.password.placeholder = profile?.hasPassword ? 'Saved — type to replace' : '';
  editor.elements.passwordAuth.placeholder = profile?.hasPasswordAuth ? 'Saved — type to replace' : 'Bearer secret-token';
  editor.elements.otpAuth.placeholder = profile?.hasOtpAuth ? 'Saved — type to replace' : 'Bearer secret-token';
  editor.elements.textChestKey.placeholder = profile?.hasTextChestKey ? 'Saved — type to replace' : 'From api.textchest.com → API keys';
  editor.querySelector('[data-when-saved="password"]').hidden = !profile?.hasPassword;
  editor.querySelector('[data-when-saved="passwordUrl"]').hidden = !profile?.hasPasswordUrl;
  editor.querySelector('[data-when-saved="passwordAuth"]').hidden = !profile?.hasPasswordAuth;
  editor.querySelector('[data-when-saved="otpUrl"]').hidden = !profile?.hasOtpUrl;
  editor.querySelector('[data-when-saved="otpAuth"]').hidden = !profile?.hasOtpAuth;
  editor.querySelector('[data-when-saved="textChestKey"]').hidden = !profile?.hasTextChestKey;
  editor.querySelector('.editor-sync').open = Boolean(profile?.hasPasswordUrl || profile?.hasOtpUrl || profile?.hasTextChestKey);
  $('#editor-delete').hidden = !profile;
  showEditorErrors([]);
  renderEditorCards();
  editor.hidden = false;
  setProfileMode('editor');
  editor.elements.profile.focus();
  editorDirty = false; // programmatic fills above don't count as edits
}

async function closeEditor(force = false) {
  // Don't silently throw away a long card/credential edit on a stray Esc or Cancel click.
  if (!force && editorDirty && !(await ask({ title: 'Discard your changes?', text: 'The changes you made to this profile are not saved yet.', yes: 'Discard', danger: true }))) return;
  editorDirty = false;
  editor.reset();
  editing = null;
  editor.hidden = true;
  setProfileMode('list');
}

function showEditorErrors(errors) {
  $('#editor-errors').textContent = errors.join(' ');
  $('#editor-errors').hidden = errors.length === 0;
}

function renderEditorCards() {
  const describeCard = (card) => `${(card.last4 ?? card.number.slice(-4)) ? `•••• ${card.last4 ?? card.number.slice(-4)}` : 'Saved card (CVV only)'}${card.expMonth ? `  ${card.expMonth}/${String(card.expYear).slice(-2)}` : ''}`;
  $('#editor-cards').replaceChildren(
    ...editing.savedCards.map((card, index) => {
      const kept = editing.keepCards.has(index);
      const item = document.createElement('li');
      item.classList.toggle('removed', !kept);
      item.append(
        Object.assign(document.createElement('span'), { textContent: describeCard(card) }),
        Object.assign(document.createElement('button'), { type: 'button', textContent: kept ? 'Remove' : 'Undo', className: kept ? 'danger' : '' }),
      );
      item.lastChild.dataset.saved = index;
      return item;
    }),
    ...editing.newCards.map((card, index) => {
      const item = document.createElement('li');
      item.append(
        Object.assign(document.createElement('span'), { textContent: `${describeCard(card)}  (new)` }),
        Object.assign(document.createElement('button'), { type: 'button', textContent: 'Remove', className: 'danger' }),
      );
      item.lastChild.dataset.added = index;
      return item;
    }),
  );
}

/** Moves the card fields into the pending list; returns false if they're empty. */
function takeCardFields() {
  const f = editor.elements;
  if (!f.cardNumber.value.trim() && !f.cardCvv.value.trim()) return false;
  editing.newCards.push({
    number: f.cardNumber.value.replace(/\D/g, ''),
    name: f.cardName.value.trim(),
    expMonth: f.cardMonth.value.trim(),
    expYear: f.cardYear.value.trim(),
    cvv: f.cardCvv.value.trim(),
  });
  for (const key of ['cardNumber', 'cardName', 'cardMonth', 'cardYear', 'cardCvv']) f[key].value = '';
  return true;
}

$('#profile-new').addEventListener('click', () => openEditor(null));

// ---------- Google Sheets import ----------

const sheetForm = $('#sheet-import');
function openSheetForm() {
  editor.hidden = true;
  editing = null;
  sheetForm.hidden = false;
  setProfileMode('sheet');
  sheetForm.elements.url.focus();
}
function closeSheetForm() {
  sheetForm.hidden = true;
  sheetForm.reset();
  setProfileMode('list');
}
$('#profile-sheet').addEventListener('click', openSheetForm);
window.fleet.onOpenSheetImport(openSheetForm);
$('#sheet-import-cancel').addEventListener('click', closeSheetForm);

sheetForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = sheetForm.elements.url.value.trim();
  if (!url) return showNotice('Paste a Google Sheets link first.');
  const result = await window.fleet.openGoogleSheet(url);
  showNotice(result.error ?? 'Sheet opened. Sign in to Google if the sheet is private, then click Import this sheet.');
});
$('#sheet-import-run').addEventListener('click', async () => {
  const url = sheetForm.elements.url.value.trim();
  if (!url) return showNotice('Paste a Google Sheets link first.');
  const result = await window.fleet.importFromSheet(url);
  if (result.error) {
    showNotice(result.error);
    if (result.needsSignIn && result.sheetUrl) await window.fleet.openGoogleSheet(result.sheetUrl);
    return;
  }
  showNotice(describeImport(result));
  closeSheetForm();
});
$('#editor-cancel').addEventListener('click', () => closeEditor()); // not `closeEditor` — the event arg would look like force=true
$('#card-add').addEventListener('click', () => {
  if (takeCardFields()) renderEditorCards();
});
$('#editor-cards').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.saved !== undefined) {
    const index = Number(button.dataset.saved);
    if (editing.keepCards.has(index)) editing.keepCards.delete(index);
    else editing.keepCards.add(index);
  } else if (button.dataset.added !== undefined) {
    editing.newCards.splice(Number(button.dataset.added), 1);
  }
  renderEditorCards();
});
editor.addEventListener('submit', async (event) => {
  event.preventDefault();
  takeCardFields(); // a card typed but not "added" is still saved
  const f = editor.elements;
  const input = {
    id: editing.id,
    ...Object.fromEntries(['profile', 'group', 'site', 'name', 'email', 'phone', 'smsNumber', 'address1', 'address2', 'city', 'state', 'zip', 'country', 'passwordUrl', 'otpUrl', 'url', 'dob', 'buyer', 'notes']
      .map((key) => [key, f[key].value])),
    favorite: f.favorite.checked,
    password: f.password.value,
    passwordAuth: f.passwordAuth.value,
    otpAuth: f.otpAuth.value,
    textChestKey: f.textChestKey.value,
    resolversText: f.resolversText.value,
    clearPassword: f.clearPassword.checked,
    clearPasswordUrl: f.clearPasswordUrl.checked,
    clearPasswordAuth: f.clearPasswordAuth.checked,
    clearOtpUrl: f.clearOtpUrl.checked,
    clearOtpAuth: f.clearOtpAuth.checked,
    clearTextChestKey: f.clearTextChestKey.checked,
    keepCards: [...editing.keepCards],
    newCards: editing.newCards,
  };
  const result = await window.fleet.saveProfile(input);
  if (result.errors.length > 0) {
    showEditorErrors(result.errors);
    renderEditorCards();
    return;
  }
  const created = !editing.id;
  closeEditor(true);
  showNotice(created ? 'Profile created. Pick it from the Profile menu to put it on this tab.' : 'Profile saved.');
});
$('#editor-delete').addEventListener('click', async () => {
  const profile = profiles.find((p) => p.id === editing?.id);
  if (!profile || !(await ask({ title: `Delete ${profile.profile}?`, text: 'Its saved logins and site data are deleted too. This cannot be undone.', yes: 'Delete', danger: true }))) return;
  await window.fleet.deleteProfiles([profile.id]);
  closeEditor(true);
  showNotice(`Deleted ${profile.profile}.`);
});

const selectedCard = () => Number($('#autofill-card')?.value) || 0;
async function runAutofill(triggerBtn = null) {
  const result = await window.fleet.invoke('autofill', state.selectedId, selectedCard());
  if (!result) return;
  if (result.error) { showNotice(result.error); return; }
  if (triggerBtn) flashButton(triggerBtn, `✓ Filled (${result.filled})`, 1300);
  if (result.cvvCard) showNotice(`Filled ${result.filled} field(s) · CVV •••• ${result.cvvCard}`);
}
async function runFillNext(triggerBtn = null) {
  const result = await window.fleet.invoke('autofillSubmit', state.selectedId, selectedCard());
  if (!result) return;
  if (result.error) showNotice(result.error);
  else if (result.expanded) showNotice(result.note ?? `Clicked "${result.expanded}".`);
  else if (triggerBtn) flashButton(triggerBtn, `✓ ${result.submitted || 'Submitted'}`, 1400);
  else showNotice(`Filled ${result.filled} field(s) → ${result.submitted}.`);
}
async function runCheckConnections() {
  const result = await window.fleet.invoke('diagnoseSync', state.selectedId);
  if (!result) return;
  if (result.error) return showNotice(result.error);
  // Multi-line result goes into the notice as monospace-ish readable text.
  const notice = $('#notice');
  notice.textContent = result.report;
  notice.hidden = false;
  notice.style.whiteSpace = 'pre-wrap';
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => { notice.hidden = true; notice.style.whiteSpace = ''; }, 20000);
}

// ---------- Rendering ----------

function render() {
  $('#new-plain-tab').hidden = profiles.length === 0; // with no accounts, + already opens such a tab
  const inBrowser = state.mode === 'browser';
  launcher.hidden = inBrowser;
  browser.hidden = !inBrowser;
  renderOrderNote();
  if (!inBrowser) return renderLaunchGroups();
  // Dense tab strip once the session grows past 15 tabs — the body uses a class to shrink
  // padding / font-size / minimum tab width, so a 25-tab shift still fits one row on a 13" screen.
  document.body.classList.toggle('tabs-dense', state.tabs.length >= 15);
  renderTabs();
  renderToolbar();
  renderLockedBar();
  renderPanel();
  renderRecorderButton();
  renderStatusStrip();
  renderFavoriteProfiles();
  if (!$('#playbooks-sheet').hidden) renderRecordingPanel();
}

// Favorite profiles (profile.favorite === true in profiles.json) show up as compact chips in the
// toolbar — click opens a NEW tab with that profile already attached. Keeps the common accounts a
// mouse click away without going through the Profiles panel.
function renderFavoriteProfiles() {
  const strip = $('#fav-profiles');
  if (!strip) return;
  const allFavs = (profiles || []).filter((p) => p.favorite && (!state.activeGroup || groupOf(p) === state.activeGroup));
  const favs = allFavs.slice(0, 8);
  strip.replaceChildren(...favs.map((p) => {
    const { color, initials } = avatarForProfile(p);
    const chip = document.createElement('button');
    chip.className = 'fav-chip';
    chip.textContent = initials;
    chip.title = `${p.profile} — Click: open its tab · Shift+Click: also Quick Login`;
    chip.dataset.profileId = p.id;
    chip.style.setProperty('--avatar', color);
    if (p.color) chip.style.background = p.color;
    return chip;
  }));
  if (allFavs.length > favs.length) {
    const more = document.createElement('button');
    more.className = 'fav-chip fav-more';
    more.textContent = `+${allFavs.length - favs.length}`;
    more.title = `${allFavs.length - favs.length} more favorites — open the Profile menu`;
    more.addEventListener('click', () => { setPanelOpen(true); togglePicker(true); });
    strip.append(more);
  }
  strip.hidden = favs.length === 0;
}
document.addEventListener('click', async (event) => {
  const chip = event.target.closest('#fav-profiles .fav-chip');
  if (!chip || !chip.dataset.profileId) return;
  const newTabId = await window.fleet.invoke('newTab', undefined, { profileId: chip.dataset.profileId });
  if (event.shiftKey && newTabId) {
    window.fleet.invoke('autoLogin', newTabId, 0);
  }
});

// Bottom status strip — the ambient info users keep re-querying through tooltips and panels.
// Shows: isolation mode, current tab's proxy IP + kind, current tab's profile, open-tab count,
// session uptime. Hidden on the launcher. Clicking the proxy opens the Proxy menu via the toolbar.
const sessionStartedAt = Date.now();
function renderStatusStrip() {
  const strip = $('#status-strip');
  if (!strip) return;
  const wasHidden = strip.hidden;
  if (state.mode !== 'browser') {
    strip.hidden = true;
    if (!wasHidden) reportInsets();
    return;
  }
  strip.hidden = false;
  if (wasHidden) reportInsets();
  const tab = selectedTab();
  const mode = state.perTabProxies ? 'Per-tab proxies' : 'Shared session';
  const proxy = tab?.proxy
    ? `${tab.proxy}${tab.proxyKind && tab.proxyKind !== 'pinned' ? ` (${tab.proxyKind})` : ''}`
    : 'Direct';
  const stats = state.poolStats;
  const cooldownNote = stats && stats.cool > 0 ? ` · ${stats.cool}/${stats.total} cooling` : '';
  const profile = tab?.profileName || 'No profile';
  strip.querySelector('.st-mode').innerHTML = `<strong>${mode}</strong>`;
  strip.querySelector('.st-proxy').innerHTML = `${escapeHTML(proxy)}${escapeHTML(cooldownNote)}`;
  strip.querySelector('.st-profile').innerHTML = escapeHTML(profile);
  const attn = state.tabs.filter((t) => t.attention).length;
  const attnText = attn > 0 ? ` · ${attn} alert` : '';
  const bulkCount = selectedTabIds().length;
  const selectedText = multi.size > 0 ? ` · ${bulkCount} selected` : '';
  strip.querySelector('.st-tabs').innerHTML = `${state.tabs.length} tab${state.tabs.length === 1 ? '' : 's'}${escapeHTML(attnText)}${escapeHTML(selectedText)}`;
  strip.querySelector('.st-zoom-level').textContent = `${Math.round((tab?.zoom ?? 1) * 100)}%`;
  const mins = Math.floor((Date.now() - sessionStartedAt) / 60000);
  const label = mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
  strip.querySelector('.st-timer').innerHTML = label;
}
function escapeHTML(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
// Keep the uptime fresh even when no state updates fire.
setInterval(() => { if (state.mode === 'browser') renderStatusStrip(); }, 30_000);

// Countdowns tick locally between state updates.
setInterval(() => {
  for (const timer of tabsEl.querySelectorAll('.timer[data-ends-at]:not([data-ends-at=""])')) {
    timer.textContent = formatRemaining(Number(timer.dataset.endsAt));
  }
  const tab = selectedTab();
  if (tab?.timerEndsAt) $('#timer-left').textContent = formatRemaining(tab.timerEndsAt);
  tickTabList();
}, 1000);

// Multi-select rules: Cmd/Ctrl-click toggles one tab in the set; Shift-click selects a range from
// the last single-selected tab. Any other click clears the set so a plain click behaves normally.
function rangeOf(fromId, toId) {
  const a = state.tabs.findIndex((t) => t.id === fromId);
  const b = state.tabs.findIndex((t) => t.id === toId);
  if (a === -1 || b === -1) return [toId];
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return state.tabs.slice(lo, hi + 1).map((t) => t.id);
}

tabsEl.addEventListener('click', (event) => {
  // A drag ends with a click synthesized on the pointerup target; drop that click so we don't
  // select-navigate to a random tab the user actually dragged over.
  if (suppressNextClick) { suppressNextClick = false; event.stopImmediatePropagation(); event.preventDefault(); return; }
  // Group chip click → toggle collapse. Right-click (handled below separately) opens the group menu.
  const chip = event.target.closest('.group-chip');
  if (chip) { command('toggleGroupCollapse', undefined, chip.dataset.groupId); return; }
  const el = event.target.closest('.tab');
  if (!el) return;
  if (event.target.closest('.close')) {
    // Closing a tab that's part of the active selection closes the WHOLE selection — the same set the
    // status strip counts as "✓ N selected" and the same tabs that show the selected ring (focused +
    // multi). A close click on a tab outside the selection closes only that tab.
    const inSelection = multi.size > 0 && (multi.has(el.dataset.id) || el.dataset.id === state.selectedId);
    if (inSelection) {
      command('closeTabs', undefined, selectedTabIds());
      multi.clear();
    } else {
      command('closeTab', el.dataset.id);
    }
    return;
  }
  if (event.metaKey || event.ctrlKey) {
    // Toggle this tab in the multi-set; keep whichever tab is "selected" selected for the view.
    if (multi.has(el.dataset.id)) multi.delete(el.dataset.id);
    else multi.add(el.dataset.id);
    renderTabs();
    return;
  }
  if (event.shiftKey && state.selectedId) {
    for (const id of rangeOf(state.selectedId, el.dataset.id)) multi.add(id);
    renderTabs();
    return;
  }
  multi.clear();
  command('selectTab', el.dataset.id);
});
tabsEl.addEventListener('auxclick', (event) => {
  const el = event.target.closest('.tab');
  if (el && event.button === 1) command('closeTab', el.dataset.id);
});

// Pointer-based tab reorder. HTML5 drag was flaky inside #chrome (user-select: none) in Electron
// even with -webkit-user-drag:element. Pointer events are simpler and give full control: we track
// position deltas, only start a "drag" once the user has moved past a small threshold (so clicks
// still work), use setPointerCapture so pointermove keeps firing even if the pointer leaves the
// element, and suppress the follow-up click so dropping doesn't also select-and-navigate the tab.
let dragState = null;
let suppressNextClick = false;

tabsEl.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target.closest('button')) return; // close / profile clicks keep working
  const el = event.target.closest('.tab');
  if (!el) return;
  suppressNextClick = false; // clear a stale suppression from a drag whose click never landed
  dragState = { id: el.dataset.id, el, startX: event.clientX, moved: false, pointerId: event.pointerId };
  try { el.setPointerCapture(event.pointerId); } catch {}
});

tabsEl.addEventListener('pointermove', (event) => {
  if (!dragState) return;
  const dx = Math.abs(event.clientX - dragState.startX);
  if (!dragState.moved) {
    if (dx < 5) return;
    dragState.moved = true;
    dragState.el.classList.add('dragging');
  }
  // Clear previous drop indicator and compute a new one by hit-testing the current pointer x.
  for (const t of tabsEl.querySelectorAll('.drop-before, .drop-after')) {
    t.classList.remove('drop-before', 'drop-after');
  }
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.tab');
  if (!target || target.dataset.id === dragState.id) return;
  const rect = target.getBoundingClientRect();
  const before = (event.clientX - rect.left) < rect.width / 2;
  target.classList.add(before ? 'drop-before' : 'drop-after');
});

tabsEl.addEventListener('pointerup', (event) => {
  const s = dragState;
  dragState = null;
  if (!s) return;
  s.el.classList.remove('dragging');
  for (const t of tabsEl.querySelectorAll('.drop-before, .drop-after')) {
    t.classList.remove('drop-before', 'drop-after');
  }
  try { s.el.releasePointerCapture(s.pointerId); } catch {}
  if (!s.moved) return;
  suppressNextClick = true;
  // Figure out where to drop. elementFromPoint on pointerup gives us whatever tab the user let go
  // over; past the strip's right edge, drop at the end.
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.tab');
  let toIndex;
  if (target && target.dataset.id !== s.id) {
    const rect = target.getBoundingClientRect();
    const before = (event.clientX - rect.left) < rect.width / 2;
    toIndex = state.tabs.findIndex((t) => t.id === target.dataset.id);
    if (!before) toIndex += 1;
    const fromIndex = state.tabs.findIndex((t) => t.id === s.id);
    if (fromIndex !== -1 && fromIndex < toIndex) toIndex -= 1;
  } else if (!target) {
    toIndex = state.tabs.length - 1;
  } else {
    return; // dropped on itself — no-op
  }
  command('moveTab', s.id, toIndex);
});

tabsEl.addEventListener('pointercancel', () => {
  if (!dragState) return;
  dragState.el.classList.remove('dragging');
  for (const t of tabsEl.querySelectorAll('.drop-before, .drop-after')) {
    t.classList.remove('drop-before', 'drop-after');
  }
  dragState = null;
});

// Cmd/Ctrl + A on the tab strip selects every tab into the multi-set.
// Cmd/Ctrl + 1 opens the login page on every selected tab (autoLogin fills credentials too).
// Cmd/Ctrl + 2 fills the current form and submits it on every selected tab (autofillSubmit).
// When nothing is multi-selected, both shortcuts fall back to the one visible tab so they still work.
// The target set for bulk shortcuts: the currently visible tab PLUS everything in the multi-set.
// Previously this returned only `multi` when it was non-empty, which meant Cmd-clicking a few
// extra tabs made the currently focused tab silently drop out of the bulk operation — unexpected.
// Now the focused tab always participates.
function selectedTabIds() {
  const ids = new Set();
  if (state.selectedId) ids.add(state.selectedId);
  for (const id of multi) ids.add(id);
  return [...ids];
}

// Shared bulk-action runner for Ctrl/Cmd + 1 and Ctrl/Cmd + 2 — triggered BOTH from the in-page
// keydown listener (fires when the TabSolo UI has focus) AND from the menu accelerator IPC (fires
// when a tab's page has focus, since Chromium menu accelerators win over page keyboard handlers).
function runBulkShortcut(name) {
  const ids = selectedTabIds();
  if (ids.length === 0) {
    showNotice('No tab selected — click a tab first.');
    return;
  }
  const label = name === 'autoLogin' ? 'Auto-login'
    : name === 'autofillSubmit' ? 'Autofill + submit'
    : 'Go home';
  showNotice(ids.length > 1 ? `${label} running on ${ids.length} tabs.` : `${label} running…`);
  // `home` is a side-effect-only navigation; command() (fire-and-forget) is enough.
  // The autofill flavors can return errors we want to surface, so they use invoke().
  if (name === 'home') {
    for (const id of ids) command('home', id);
    return;
  }
  Promise.all(ids.map((id) => window.fleet.invoke(name, id, 0))).then((results) => {
    const errors = results.map((r, i) => r?.error && { id: ids[i], msg: r.error }).filter(Boolean);
    if (errors.length === 0) return;
    if (errors.length === ids.length) {
      showNotice(`${label} failed: ${errors[0].msg}`, 8000);
    } else {
      showNotice(`${label}: ${errors.length} of ${ids.length} tab(s) failed — ${errors[0].msg}`, 8000);
    }
  });
}
window.fleet.onBulkShortcut(runBulkShortcut);

// Main process asks us to prompt for a watch pattern (text or /regex/). Simple prompt() is enough
// here — the input is non-sensitive and this stays out of the way.
window.fleet.onPromptWatch?.(async ({ tabIds, current }) => {
  const many = tabIds.length > 1;
  const value = await askInput({
    title: many ? `Watch ${tabIds.length} tabs for URL` : 'Watch tab for URL',
    text: `Alert, with a sound, when ${many ? 'each of these tabs' : 'this tab'} reaches a URL matching this substring or /regex/. Leave empty to clear.`,
    value: current || '',
    placeholder: 'e.g. checkout or /queue|cart/i',
    yes: 'Save watch',
  });
  if (value === null) return;
  for (const tabId of tabIds) command('setWatchPattern', tabId, value);
  if (value.trim()) showNotice(`Watching ${many ? `${tabIds.length} tabs` : 'tab'} for "${value.trim()}"`);
  else showNotice('Watch cleared.');
});

window.fleet.onPromptGroupRename?.(async ({ id, name }) => {
  const next = await askInput({
    title: 'Rename tab group',
    text: 'Enter a short name for this tab group.',
    value: name || '',
    placeholder: 'Group name',
    yes: 'Rename',
  });
  if (next && next.trim()) command('renameGroup', undefined, { id, name: next.trim() });
});

// Click an attention-flagged tab to acknowledge and clear the flag.
tabsEl.addEventListener('click', (event) => {
  if (suppressNextClick) return; // a just-finished drag isn't an acknowledgement (bubble guard consumes the flag)
  const el = event.target.closest('.tab.attention');
  if (!el) return;
  command('clearAttention', el.dataset.id);
}, true);

// Recent-messages popover anchored to the status strip. Opens on 🕘 click, closes on backdrop /
// Esc. Shows the last 50 notices with relative timestamps so the rep can catch what they missed.
const historyPopover = $('#history-popover');
const historyBtn = $('#st-history-btn');
async function openHistory() {
  const list = await window.fleet.recentNotices();
  const ul = $('#history-list');
  if (!Array.isArray(list) || list.length === 0) {
    ul.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: 'No recent messages.' }));
  } else {
    const rel = (ms) => {
      const d = Math.max(0, Math.round((Date.now() - ms) / 1000));
      if (d < 60) return `${d}s ago`;
      if (d < 3600) return `${Math.round(d / 60)}m ago`;
      return `${Math.round(d / 3600)}h ago`;
    };
    ul.replaceChildren(...list.map(({ text, at }) => {
      const li = document.createElement('li');
      const time = document.createElement('time');
      time.textContent = rel(at);
      li.append(time, document.createTextNode(text));
      return li;
    }));
  }
  historyPopover.hidden = false;
}
historyBtn?.addEventListener('click', openHistory);

// Account health map, keyed by profile id. Populated when Profiles → Check All Account Logins
// runs; the main process broadcasts the new results, we store and re-render the picker.
const accountHealthByProfile = new Map();
async function loadInitialHealth() {
  try {
    const cache = await window.fleet.accountHealth?.();
    if (cache?.results) for (const r of cache.results) accountHealthByProfile.set(r.profileId, r);
  } catch {}
}
loadInitialHealth();
window.fleet.onAccountHealthChanged?.(({ results }) => {
  accountHealthByProfile.clear();
  for (const r of results) accountHealthByProfile.set(r.profileId, r);
  if (!pickerMenu.hidden) renderPickerList();
});
$('#history-close')?.addEventListener('click', () => { historyPopover.hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !historyPopover.hidden) historyPopover.hidden = true; });
document.addEventListener('click', (e) => {
  if (historyPopover.hidden) return;
  if (historyPopover.contains(e.target) || historyBtn.contains(e.target)) return;
  historyPopover.hidden = true;
});

// ⌘P / Ctrl+P — fuzzy jump between open tabs. Searches title + host + profile; Enter switches,
// Esc closes, Up/Down move the highlight. The one place to land when you're deep in 20 tabs.
const paletteEl = $('#palette');
const paletteInput = $('#palette-input');
const paletteList = $('#palette-list');
let paletteFiltered = [];
let paletteIndex = 0;

function paletteCommands() {
  return [
    { kind: 'cmd', id: 'quick-login', title: 'Quick login current tab', meta: '⌘1', run: () => runAutoLogin(state.selectedId) },
    { kind: 'cmd', id: 'quick-login-all', title: 'Quick login all open account tabs', meta: 'Bulk', run: () => $('#profile-login-all')?.click() },
    { kind: 'cmd', id: 'clean-tab', title: 'New clean tab (next unused account)', meta: '⌘⇧N', run: () => command('openCleanTab') },
    { kind: 'cmd', id: 'plain-tab', title: 'New tab without a profile', meta: '⌘⌥T', run: () => command('newPlainTab') },
    { kind: 'cmd', id: 'clone-next', title: 'Open current page in next unused account', meta: 'Account', run: () => command('cloneIntoNextProfile') },
    { kind: 'cmd', id: 'autofill', title: 'Autofill + submit current form', meta: '⌘⇧Enter', run: () => runFillNext() },
    { kind: 'cmd', id: 'burn', title: 'Switch current tab to a new IP', meta: '⌘B', run: () => command('burn') },
    { kind: 'cmd', id: 'zoom-in', title: 'Zoom in', meta: '⌘+', run: () => command('zoomIn') },
    { kind: 'cmd', id: 'zoom-out', title: 'Zoom out', meta: '⌘−', run: () => command('zoomOut') },
    { kind: 'cmd', id: 'zoom-reset', title: 'Reset zoom to 100%', meta: '⌘0', run: () => command('zoomReset') },
    { kind: 'cmd', id: 'close-dupes', title: 'Close duplicate tabs', meta: 'Cleanup', run: () => command('closeDuplicateTabs') },
    { kind: 'cmd', id: 'copy-urls', title: 'Copy all open tab URLs', meta: 'Clipboard', run: () => command('copyAllTabUrls') },
    { kind: 'cmd', id: 'health', title: 'Check all account logins', meta: 'Health', run: () => $('#profile-check-health')?.click() },
    { kind: 'cmd', id: 'orders', title: 'Open Orders', meta: '⌘⇧U', run: () => openOrders() },
    { kind: 'cmd', id: 'settings', title: 'Open Settings', meta: '⌘,', run: () => openSettings() },
    { kind: 'cmd', id: 'shortcuts', title: 'Keyboard shortcuts', meta: '?', run: () => openShortcutsSheet() },
  ];
}

function buildPaletteItems(raw) {
  const trimmed = String(raw ?? '').trim();
  if (trimmed.startsWith('>')) {
    const q = trimmed.slice(1).trim().toLowerCase();
    return paletteCommands().filter((c) => !q || `${c.title} ${c.meta}`.toLowerCase().includes(q));
  }
  if (trimmed.startsWith('@')) {
    const q = trimmed.slice(1).trim().toLowerCase();
    const openByProfile = new Map();
    for (const t of state.tabs) if (t.profileId && !openByProfile.has(t.profileId)) openByProfile.set(t.profileId, t);
    return activeProfiles()
      .filter((p) => !q || `${p.profile} ${p.email ?? ''} ${p.site ?? ''}`.toLowerCase().includes(q))
      .slice(0, 60)
      .map((p) => {
        const existingTab = openByProfile.get(p.id);
        return {
          kind: 'account',
          profile: p,
          tabId: existingTab?.id ?? null,
          slot: existingTab?.slot ?? null,
          title: p.profile,
          meta: [accountStatus(p.id, null).text, p.email].filter(Boolean).join(' · '),
        };
      });
  }
  const q = trimmed.toLowerCase();
  const tabItems = state.tabs
    .filter((t) => !q || `${t.title ?? ''} ${t.url ?? ''} ${t.profileName ?? ''} ${t.slot}`.toLowerCase().includes(q))
    .map((t) => {
      let host = '';
      try { host = new URL(t.url).host; } catch {}
      return {
        kind: 'tab',
        id: t.id,
        slot: t.slot,
        icon: favicons.get(t.id) || '',
        title: t.title,
        meta: [t.profileName, host].filter(Boolean).join(' · '),
      };
    });
  if (!q) return tabItems;
  const acctMatches = activeProfiles()
    .filter((p) => `${p.profile} ${p.email ?? ''}`.toLowerCase().includes(q))
    .slice(0, 5)
    .map((p) => ({
      kind: 'account',
      profile: p,
      tabId: state.tabs.find((t) => t.profileId === p.id)?.id ?? null,
      title: p.profile,
      meta: [accountStatus(p.id, null).text, p.email].filter(Boolean).join(' · '),
    }));
  const cmdMatches = paletteCommands()
    .filter((c) => c.title.toLowerCase().includes(q))
    .slice(0, 4);
  return [...tabItems, ...acctMatches, ...cmdMatches];
}

function openPalette(prefix = '') {
  if (state.mode !== 'browser') return;
  paletteInput.value = prefix;
  paletteIndex = prefix ? 0 : Math.max(0, state.tabs.findIndex((t) => t.id === state.selectedId));
  renderPalette();
  setModal('#palette', true);
  paletteInput.focus();
  if (prefix) paletteInput.setSelectionRange(prefix.length, prefix.length);
}

function executePaletteItem(item, { quickLogin = false } = {}) {
  if (!item) return;
  setModal('#palette', false);
  if (item.kind === 'tab') {
    command('selectTab', item.id);
    if (quickLogin) runAutoLogin(item.id);
  } else if (item.kind === 'account') {
    if (item.tabId) {
      command('selectTab', item.tabId);
      if (quickLogin) runAutoLogin(item.tabId);
    } else {
      window.fleet.invoke('newTab', undefined, { profileId: item.profile.id, select: true }).then((newId) => {
        if (quickLogin && newId) runAutoLogin(newId);
      });
    }
  } else if (item.kind === 'cmd') {
    item.run?.();
  }
}

function renderPalette() {
  paletteFiltered = buildPaletteItems(paletteInput.value);
  if (paletteIndex >= paletteFiltered.length) paletteIndex = Math.max(0, paletteFiltered.length - 1);
  paletteList.replaceChildren(...paletteFiltered.map((item, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === paletteIndex));
    li.dataset.index = String(i);
    if (item.kind === 'tab') li.dataset.id = item.id;
    const badge = item.kind === 'tab'
      ? `<span class="slot">${item.slot}</span>`
      : `<span class="palette-badge">${item.kind === 'account' ? 'Acct' : 'Cmd'}</span>`;
    li.innerHTML = badge +
      (item.icon ? `<img src="${escapeHTML(item.icon)}" alt="">` : '') +
      `<span>${escapeHTML(item.title)}</span>` +
      `<span class="meta">${escapeHTML(item.meta || '')}</span>`;
    return li;
  }));
}
paletteInput?.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
paletteInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { setModal('#palette', false); return; }
  if (event.key === 'ArrowDown') { event.preventDefault(); paletteIndex = Math.min(paletteFiltered.length - 1, paletteIndex + 1); renderPalette(); return; }
  if (event.key === 'ArrowUp')   { event.preventDefault(); paletteIndex = Math.max(0, paletteIndex - 1); renderPalette(); return; }
  if (event.key === 'Enter' && paletteFiltered[paletteIndex]) {
    event.preventDefault();
    executePaletteItem(paletteFiltered[paletteIndex], { quickLogin: event.shiftKey });
  }
});
paletteList?.addEventListener('click', (event) => {
  const li = event.target.closest('li');
  if (!li) return;
  const item = paletteFiltered[Number(li.dataset.index)];
  executePaletteItem(item, { quickLogin: event.shiftKey });
});
window.fleet.onOpenPalette?.(() => openPalette());

window.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey)) return;
  if (event.target.matches('input, textarea, [contenteditable]')) return;
  if (state.mode !== 'browser') return;
  const key = event.key.toLowerCase();
  if (key === 'a') {
    event.preventDefault();
    multi.clear();
    for (const t of state.tabs) multi.add(t.id);
    renderTabs();
    return;
  }
  if (key === '1' || key === '2' || key === '3') {
    event.preventDefault();
    runBulkShortcut(key === '1' ? 'autoLogin' : key === '2' ? 'autofillSubmit' : 'home');
    return;
  }
});
tabsEl.addEventListener('contextmenu', (event) => {
  const chip = event.target.closest('.group-chip');
  if (chip) {
    event.preventDefault();
    command('groupMenu', undefined, chip.dataset.groupId);
    return;
  }
  const el = event.target.closest('.tab');
  if (!el) return;
  event.preventDefault();
  command('tabMenu', el.dataset.id, selectedTabIds());
});

// + opens the next account that has no tab yet; right-click or Alt+click opens a tab without an account.
$('#new-tab').addEventListener('click', (event) => command(event.altKey ? 'newPlainTab' : 'newTab'));
$('#new-tab').addEventListener('contextmenu', (event) => { event.preventDefault(); command('newPlainTab'); });
$('#new-tab').title = 'New tab on the next free account. Right-click or Alt+click: a tab without a profile.';
$('#new-plain-tab').addEventListener('click', () => command('newPlainTab'));
$('#reload').addEventListener('click', () => command(selectedTab()?.loading ? 'stop' : 'reload'));
for (const button of document.querySelectorAll('[data-cmd]')) {
  button.addEventListener('click', () => command(button.dataset.cmd));
}
// 🧹 Clear button — bulk when multi-select active, single-tab hardReset otherwise.
$('#clear-tab-btn')?.addEventListener('click', () => {
  const ids = selectedTabIds();
  if (multi.size > 0 && ids.length > 1) {
    // Fire the IPC-level bulk command so the backend handles dedupe + reload.
    command('clearCookiesOn', undefined, ids);
  } else {
    command('hardReset');
  }
});
$('#region').addEventListener('change', (event) => command('setRegion', state.selectedId, event.target.value));

// Address bar: autocomplete over recent URLs (persisted to localStorage) + a built-in list of
// common ticketing destinations. Pressing Enter navigates to the typed text when no suggestion is
// highlighted, or the highlighted suggestion otherwise. ↑ / ↓ move the highlight.
const KNOWN_DESTINATIONS = [
  { url: 'https://www.ticketmaster.com/member', label: 'Ticketmaster — My Member' },
  { url: 'https://www.ticketmaster.com/myaccount', label: 'Ticketmaster — My Account' },
  { url: 'https://www.ticketmaster.com/orders', label: 'Ticketmaster — Orders' },
  { url: 'https://www.ticketmaster.ca/member', label: 'Ticketmaster CA — My Member' },
  { url: 'https://www.axs.com/mytickets', label: 'AXS — My Tickets' },
  { url: 'https://seatgeek.com/account', label: 'SeatGeek — Account' },
  { url: 'https://www.stubhub.com/account/orders', label: 'StubHub — Orders' },
  { url: 'https://app.seatscouts.com', label: 'Automatiq Sync' },
];
const RECENT_URL_KEY = 'fleet.recentUrls';
let recentUrls = [];
try { recentUrls = JSON.parse(localStorage.getItem(RECENT_URL_KEY) ?? '[]'); } catch {}
function rememberURL(url) { rememberURLs([url]); }
// One write for the lot, and none when nothing moved: this runs for every tab on every state update.
function rememberURLs(urls) {
  for (const url of urls) {
    if (typeof url !== 'string' || !/^https?:/i.test(url)) continue;
    recentUrls = [url, ...recentUrls.filter((u) => u !== url)].slice(0, 50);
  }
  const json = JSON.stringify(recentUrls);
  if (json === rememberURLs.written) return;
  rememberURLs.written = json;
  try { localStorage.setItem(RECENT_URL_KEY, json); } catch {}
}

const addressSuggest = $('#address-suggest');
let suggestIndex = -1;
let suggestItems = [];
function hideSuggest() { addressSuggest.hidden = true; suggestIndex = -1; }
function renderSuggest() {
  const q = address.value.trim().toLowerCase();
  if (!q) { hideSuggest(); return; }
  const pool = [...recentUrls.map((u) => ({ url: u, label: u })), ...KNOWN_DESTINATIONS];
  const seen = new Set();
  suggestItems = [];
  for (const item of pool) {
    if (suggestItems.length >= 8) break;
    if (seen.has(item.url)) continue;
    if (!item.url.toLowerCase().includes(q) && !item.label.toLowerCase().includes(q)) continue;
    seen.add(item.url);
    suggestItems.push(item);
  }
  if (suggestItems.length === 0) { hideSuggest(); return; }
  addressSuggest.replaceChildren(...suggestItems.map((item, i) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === suggestIndex));
    li.dataset.url = item.url;
    li.innerHTML = `<strong>${escapeHTML(item.label)}</strong><span>${escapeHTML(item.url)}</span>`;
    return li;
  }));
  addressSuggest.hidden = false;
}
address.addEventListener('input', () => { suggestIndex = -1; renderSuggest(); });
address.addEventListener('blur', () => setTimeout(hideSuggest, 150));
addressSuggest.addEventListener('mousedown', (event) => {
  // mousedown (not click) because blur fires first and hides the list before click would land.
  const li = event.target.closest('li');
  if (!li) return;
  event.preventDefault();
  address.value = li.dataset.url;
  rememberURL(li.dataset.url);
  hideSuggest();
  command('navigate', undefined, li.dataset.url);
  address.blur();
});

let addressSubmitBroadcast = false;
let addressSubmitNewTab = false;
address.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.shiftKey) addressSubmitBroadcast = true;
  if (event.key === 'Enter' && event.altKey) addressSubmitNewTab = true;
});
address.addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text/plain') ?? '';
  if (!text.includes('\n')) return;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
  if (lines.length < 2) return;
  event.preventDefault();
  rememberURLs(lines);
  hideSuggest();
  command('openURLs', undefined, lines);
  address.blur();
});
$('#address-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const chosen = suggestIndex >= 0 && suggestItems[suggestIndex] ? suggestItems[suggestIndex].url : address.value;
  rememberURL(chosen);
  hideSuggest();
  if (addressSubmitNewTab) {
    addressSubmitNewTab = false;
    addressSubmitBroadcast = false;
    command('openCleanTab', undefined, { url: chosen });
  } else if (addressSubmitBroadcast) {
    const ids = selectedTabIds();
    for (const id of ids) command('navigate', id, chosen);
    showNotice(ids.length > 1 ? `Navigated ${ids.length} tabs to ${chosen}` : `Navigated to ${chosen}`);
    addressSubmitBroadcast = false;
  } else {
    command('navigate', undefined, chosen);
  }
  address.blur();
});
address.addEventListener('focus', () => address.select());
address.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (!addressSuggest.hidden) { hideSuggest(); event.preventDefault(); return; }
    address.value = selectedTab()?.url ?? '';
    address.blur();
    return;
  }
  if (addressSuggest.hidden || suggestItems.length === 0) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    suggestIndex = (suggestIndex + 1) % suggestItems.length;
    renderSuggest();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    suggestIndex = (suggestIndex - 1 + suggestItems.length) % suggestItems.length;
    renderSuggest();
  }
});

function reportInsets() {
  const strip = $('#status-strip');
  const bottom = strip && !strip.hidden ? Math.ceil(strip.getBoundingClientRect().height) : 0;
  window.fleet.setInsets({
    top: Math.ceil($('#chrome').getBoundingClientRect().height),
    bottom,
    left: panel.hidden ? 0 : PANEL_WIDTH,
    right: 0,
  });
  panel.style.top = `${Math.ceil($('#chrome').getBoundingClientRect().height)}px`;
  panel.style.bottom = `${bottom}px`;
}
new ResizeObserver(reportInsets).observe($('#chrome'));
if ($('#status-strip')) new ResizeObserver(reportInsets).observe($('#status-strip'));

window.fleet.onState((next) => {
  // Learn from where the user has actually been: any URL in the current state that isn't already
  // in the recent list is prepended. Keeps the autocomplete tied to real usage.
  rememberURLs((next.tabs ?? []).map((t) => t.url));
  const open = new Set((next.tabs ?? []).map((t) => t.id));
  for (const id of [...favicons.keys()]) if (!open.has(id)) favicons.delete(id);
  // Drop a shown OTP once it's been used: its tab navigated away (code submitted), the tab closed,
  // or it's older than the OTP lifetime. Stops the user re-copying a stale code on the next login.
  for (const [pid, origin] of otpCodeOrigin) {
    const t = next.tabs?.find((x) => x.id === origin.tabId);
    if (!t || t.url !== origin.url || Date.now() - origin.at > OTP_TTL_MS) {
      otpCodes.delete(pid);
      otpCodeOrigin.delete(pid);
    }
  }
  if (next.selectedId !== state.selectedId && next.tabs?.some((tab) => tab.id === state.selectedId)) leaveOrdersPage();
  state = next;
  render();
  if (!$('#group-sheet').hidden && groupDialog.renaming === null) renderGroupDialog();
});
window.fleet.onFocusAddress(() => address.focus());
window.fleet.onFavicon((id, icon) => {
  if (icon) favicons.set(id, icon);
  else favicons.delete(id);
  if (state?.mode === 'browser') renderTabs();
});

Promise.all([window.fleet.getInitial(), window.fleet.getSnippets(), window.fleet.listProfiles()]).then(([initial, savedSnippets, savedProfiles]) => {
  palette = initial.palette;
  snippets = savedSnippets;
  profiles = savedProfiles;
  $('#timer-presets').replaceChildren(...initial.timerPresets.map((minutes) => {
    const button = document.createElement('button');
    button.textContent = `${minutes}m`;
    button.dataset.minutes = minutes;
    return button;
  }));
  renderSwatches();
  renderSnippets();
  fillForm(initial.config);
  // The Settings-sheet theme (localStorage) is the user's standing choice; re-apply it so it wins
  // over the launcher config theme fillForm just set — otherwise a theme picked in Settings reverts.
  try { const t = localStorage.getItem('theme'); if (t) applyTheme(t); } catch {}
  let panelOpen = false;
  try {
    panelOpen = localStorage.getItem('panelOpen') === '1';
  } catch {}
  setPanelOpen(panelOpen);
  for (const [id, icon] of Object.entries(initial.favicons ?? {})) favicons.set(id, icon);
  state = initial.state;
  render();
  $('#boot').hidden = true; // initial state is in; drop the startup placeholder
}).catch((error) => {
  // Don't leave the spinner turning forever if startup fails — say so.
  $('#boot')?.querySelector('.boot-spinner')?.remove();
  const p = $('#boot')?.querySelector('p');
  if (p) p.textContent = `Couldn't start TabSolo: ${error?.message || 'unknown error'}. Try restarting.`;
});

for (const id of ['clear-all-data', 'clear-all-btn', 'clear-all-launch']) {
  document.getElementById(id)?.addEventListener('click', () => window.fleet.command('clearAllBrowsingData'));
}
