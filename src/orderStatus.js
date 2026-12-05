'use strict';

// Local status layered on top of Automatiq orders. Automatiq doesn't tell us whether a rep has
// touched an order yet — that bookkeeping lives here. Three states:
//   - new:     fetched from Automatiq, nothing done on this machine
//   - working: the rep clicked Search / auto-opened the event tab for it
//   - handled: the rep marked it done (toggle from the Orders panel), or confirmed it
//
// Each order also keeps when work on it started and ended, so the app can say how long buying took.
//
// Persisted as a plain `{ orderId: { status, updatedAt, startedAt, doneAt } }` map in order-status.json. Shape kept
// forward-compatible — new fields can be added without breaking older installs.

const fs = require('node:fs');
const path = require('node:path');

const VALID = new Set(['new', 'working', 'handled']);

function createOrderStatusStore(filePath) {
  let map = loadStore(filePath);

  const save = () => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(map, null, 2));
    } catch {}
  };

  return {
    get(id) { return map[String(id)]?.status ?? 'new'; },
    /** When work on the order started and when it was handled (ms), as far as this machine saw. */
    times(id) {
      const entry = map[String(id)];
      return { startedAt: entry?.startedAt ?? null, doneAt: entry?.doneAt ?? null };
    },
    /** How long orders took from first opened to handled, over those finished since `since`. */
    buyTimes(since = 0) {
      const took = Object.values(map).filter((e) => e.startedAt && e.doneAt && e.doneAt >= since).map((e) => e.doneAt - e.startedAt);
      return { count: took.length, average: took.length ? Math.round(took.reduce((a, b) => a + b, 0) / took.length) : null };
    },
    all() { return { ...map }; },
    set(id, status) {
      if (!id || !VALID.has(status)) return;
      const now = Date.now();
      const was = map[String(id)] ?? {};
      // Reopening clears the clock; working starts it once; handling stops it (an order never opened has no time).
      const startedAt = status === 'new' ? null : was.startedAt ?? (status === 'working' ? now : null);
      const doneAt = status === 'handled' ? was.doneAt ?? now : null;
      map[String(id)] = { status, updatedAt: now, startedAt, doneAt };
      save();
    },
    /** Only promotes new → working. Explicit set() wins over this. Used by the auto-open watcher. */
    touch(id) {
      if (!id) return;
      const existing = map[String(id)];
      if (existing && existing.status !== 'new') return;
      map[String(id)] = { status: 'working', updatedAt: Date.now(), startedAt: Date.now(), doneAt: null };
      save();
    },
    forget(ids) {
      if (!Array.isArray(ids)) return;
      let changed = false;
      for (const id of ids) if (map[String(id)]) { delete map[String(id)]; changed = true; }
      if (changed) save();
    },
  };
}

function loadStore(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const out = {};
    for (const [id, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== 'object') continue;
      const status = VALID.has(entry.status) ? entry.status : 'new';
      const updatedAt = Number(entry.updatedAt) || 0;
      out[String(id)] = { status, updatedAt, startedAt: Number(entry.startedAt) || null, doneAt: Number(entry.doneAt) || null };
    }
    return out;
  } catch {
    return {};
  }
}

module.exports = { createOrderStatusStore };
