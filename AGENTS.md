# Rules for anyone, human or coding agent, changing TabSolo

## 1. Do not change the browser engine

Logins and carts work with the engine exactly as it is. Most work here is UI and productivity: build it
without touching the engine. Do not "fix", tidy, refactor, reformat, rename, upgrade or optimise it, and
do not change it as a side effect of a feature.

The engine is everything a website can notice, plus how accounts are kept apart:

- **Identity:** user agent, brands, client hints, request headers, languages, GPU, canvas and audio noise,
  `window.chrome`, native page APIs. `src/stealth-preload.js` and the debugger code in `src/main.js`.
- **Clock:** time zone and proxy clock. `src/clock.js` and the zone code in `src/main.js`.
- **Sessions:** cookies, storage size, permissions, partitions, kept logins.
- **Proxies:** choosing, pinning, switching and signing in to them. `src/proxy.js`.
- **Login and cart pages:** they are handled like every other page. Never add a special case for them.
  Also autofill, Quick login's typing and clicking, and how pages are loaded.
  One approved exception (owner, 2026-12-16): `checkLockedPage` in `src/main.js` reads the visible text of
  Ticketmaster, AXS and SeatGeek pages from an isolated world, only to mark locked accounts. It must never
  click, type, change or send anything, and must not be widened without a new yes.
- **Engine defaults and version:** the default of any setting above, Chromium switches, the Electron version.

Features may *call* the engine (open a tab, switch an IP, run Quick login). They may not alter how it works.

## 2. The lock

`scripts/engine-lock.js` compares the engine with `scripts/engine-lock.json`. It runs in `npm test` and
before every Mac and Windows build, and fails if a guarded part changed.

If it fails, **undo your engine change** and find a way that leaves the engine alone. If there is none,
stop and ask the owner: say what would change, why, and what a website could notice.

Only after the owner has said yes to that specific engine change:

```bash
node scripts/engine-lock.js --accept "what the owner approved"
```

"Add this feature", "fix this bug" or "make the tests pass" is not that yes. Never edit
`engine-lock.json` by hand, and never remove, skip or loosen the lock or its test. Say in your reply that
the lock was updated.

## 3. Before you finish

- Run `npm test`. For UI work also run `npm run test:e2e` with the screen unlocked; it must print
  `All Electron tests passed`.
- Never throw away commits or uncommitted work (`git reset --hard`, `git checkout .`, `git clean`) without
  the owner's yes. Finished work was lost that way once. If something seems to be missing, check `git reflog`.
- Commit, push or release only when the owner asks.
