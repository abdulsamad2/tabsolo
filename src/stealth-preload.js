'use strict';

// Unless native-page compatibility is enabled, patches the page's main world before page scripts run;
// with it enabled, only fills in window.chrome (see fillChrome). Each frame of each WebContentsView loads
// this preload (webPreferences.nodeIntegrationInSubFrames = true in main.js), so iframes get the same
// stealth as the top document — bot.sannysoft's HEADCHR_IFRAME check reads window.chrome on iframes.
//
// Sandbox-friendly: only `webFrame` and `contextBridge` are used, which are available in a sandboxed
// preload with context isolation. If a define throws, the rest still runs.

const { webFrame, ipcRenderer, contextBridge } = require('electron');

// Recorder bridge. When main injects the recorder script via webContents.executeJavaScript, it
// posts { __fleetRecord: true, ... } events to the page's window. postMessage crosses the context-
// isolation boundary into this preload, so we can forward each event to the main process.
try {
  window.addEventListener('message', (event) => {
    if (event?.source !== window) return;
    const data = event?.data;
    if (!data) return;
    if (data.__fleetRecord === true) { try { ipcRenderer.send('record:action', data); } catch (_) {} }
    else if (data.__fleetReplay === true) { try { ipcRenderer.send('replay:progress', data); } catch (_) {} }
  });
} catch (_) {}

// Seat finder and price colours. webContents.executeJavaScriptInIsolatedWorld holds a script until the
// page stops loading, and Ticketmaster's ad frames keep big pages loading for good, so main sends the
// script here and it runs at once in the same hidden world (7302): the page can't see it.
if (process.isMainFrame) {
  ipcRenderer.on('fleet:seat-world', async (_event, id, code) => {
    let value = null;
    try { value = await webFrame.executeJavaScriptInIsolatedWorld(7302, [{ code }], true); } catch (_) {}
    try { ipcRenderer.send('fleet:seat-world-done', id, value); } catch (_) { ipcRenderer.send('fleet:seat-world-done', id, null); }
  });
}

// Encrypted-clipboard paste interceptor. Secrets copied in TabSolo land on the system clipboard as
// `TF~<base64>` tokens; this handler sniffs paste events, swaps the token for the real plaintext
// via a sync IPC round-trip to main, and lets Chromium insert the plaintext into the focused field.
// If decryption fails (different launch, no matching key) the token is cleared, so other apps that
// read the clipboard never see TabSolo's secrets.
const CLIP_PREFIX = 'TF~';
try {
  document.addEventListener('paste', (event) => {
    try {
      const raw = event.clipboardData?.getData('text/plain');
      if (!raw || !raw.startsWith(CLIP_PREFIX)) return;
      // Synchronous IPC — paste must be substituted inside the same event handler.
      // Main decides from this whether the copied value may go here (a card number only into a payment field).
      const box = document.activeElement;
      const about = [box?.name, box?.id, box?.placeholder, box?.getAttribute?.('aria-label'), box?.getAttribute?.('autocomplete'), box?.labels?.[0]?.textContent].join(' ');
      const field = box?.type === 'password' ? 'password'
        : /\bcc-|card|cc.?num|\bpan\b|cvv|cvc|\bcsc\b|security.?code|expir|exp.?(date|month|year)|mm.?\/.?yy/i.test(about) ? 'card' : 'other';
      const plain = ipcRenderer.sendSync('clipboard:decrypt-sync', raw, field);
      event.preventDefault();
      event.stopPropagation();
      if (typeof plain !== 'string' || plain.length === 0) return;
      // A normal edit of the focused field. Email and number boxes reject setRangeText, so pasting a
      // copied secret into them used to do nothing.
      if (document.execCommand('insertText', false, plain)) return;
      const el = document.activeElement;
      if (el && typeof el.setRangeText === 'function' && 'selectionStart' in el) {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        el.setRangeText(plain, start, end, 'end');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch (_) {}
  }, true);
} catch (_) {}

// Per-session seed is passed through webPreferences.additionalArguments (set in main.js) and lands in
// process.argv as --fleet-seed=<hex>. Preloads in subframes see the same argv as the main frame.
const seedArg = process.argv.find((a) => typeof a === 'string' && a.startsWith('--fleet-seed='));
const seedRaw = seedArg ? seedArg.slice('--fleet-seed='.length) : '1';
// Format gate so a future refactor that pipes a non-hex source (profile name, env var) into the
// seed can't turn this inline interpolation into webFrame.executeJavaScript string injection.
const seedHex = /^[0-9a-f]{1,16}$/i.test(seedRaw) ? seedRaw : '1';

// PAGE_APIS: the window.chrome, window-size, payment and audio changes. They use the helpers of the masking text
// that main hands over (see the last lines). Only with Settings → Native page APIs turned off (it is on by default).
const PAGE_APIS = `
    const SEED = parseInt('${seedHex}', 16) || 1;
    // ----- window.chrome.* ---------------------------------------------------------------------
    // Chrome on a regular page has chrome.loadTimes, chrome.csi and chrome.app, in that order, the two
    // functions unnamed, and no chrome.runtime (that went with Chrome's built-in extension). Checked
    // against Jancy's Chrome-patched engine 2026-12-12.
    try {
      if (!window.chrome) window.chrome = {};
      const chrome = window.chrome;
      if (typeof chrome.loadTimes !== 'function') {
        const start = Date.now() / 1000;
        chrome.loadTimes = asNative(function () {
          return {
            requestTime: start, startLoadTime: start, commitLoadTime: start,
            finishDocumentLoadTime: start, finishLoadTime: start, firstPaintTime: start,
            firstPaintAfterLoadTime: 0, navigationType: 'Other',
            wasFetchedViaSpdy: false, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
            wasAlternateProtocolAvailable: false, connectionInfo: 'h2',
          };
        }, 'function () { [native code] }');
      }
      if (typeof chrome.csi !== 'function') {
        chrome.csi = asNative(function () {
          return { startE: Date.now(), onloadT: Date.now(), pageT: performance.now(), tran: 15 };
        }, 'function () { [native code] }');
      }
      if (!chrome.app) {
        chrome.app = {
          isInstalled: false,
          InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
          RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
          getDetails: asNative(function getDetails() { return null; }, 'function getDetails() { [native code] }'),
          getIsInstalled: asNative(function getIsInstalled() { return false; }, 'function getIsInstalled() { [native code] }'),
          installState: asNative(function installState(cb) { if (typeof cb === 'function') cb('not_installed'); }, 'function installState() { [native code] }'),
          runningState: asNative(function runningState() { return 'cannot_run'; }, 'function runningState() { [native code] }'),
        };
      }
    } catch (_) {}

    // ----- iframe.contentWindow.chrome -------------------------------------------------------
    // bot.sannysoft HEADCHR_IFRAME and fp-collect iframeChrome create a blank same-origin iframe and
    // read iframe.contentWindow.chrome synchronously. Even with nodeIntegrationInSubFrames, our
    // preload may not have executed in that frame yet, so patch the contentWindow getter: whenever a
    // page reads it, copy chrome into the child's main world and mask its toString. Only runs for
    // same-origin frames (cross-origin access throws and is caught).
    try {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
      if (descriptor && descriptor.get) {
        const patchedGetter = native(descriptor.get, (target, thisArg, args) => {
          const win = applyNative(target, thisArg, args);
          try {
            if (win && !win.chrome) win.chrome = window.chrome;
            maskRealm(win);
          } catch (_) {}
          return win;
        });
        Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
          get: patchedGetter,
          configurable: true,
          enumerable: true,
        });
      }
      // contentDocument similarly: fp-collect sometimes reaches through contentDocument.defaultView.
      const docDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
      if (docDescriptor && docDescriptor.get) {
        const patchedDocGetter = native(docDescriptor.get, (target, thisArg, args) => {
          const doc = applyNative(target, thisArg, args);
          try {
            const win = doc && doc.defaultView;
            if (win && !win.chrome) win.chrome = window.chrome;
            maskRealm(win);
          } catch (_) {}
          return doc;
        });
        Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
          get: patchedDocGetter,
          configurable: true,
          enumerable: true,
        });
      }
    } catch (_) {}

    // ----- Window dimensions ------------------------------------------------------------------
    // TabSolo puts a sidebar beside the tab view, so a page sees window.innerWidth = 1080 and
    // window.outerWidth = 1400. Stock Chrome has outer ≈ inner (the window chrome has no horizontal
    // bars); the 320-pixel gap is a tell. Reclamp outer dimensions to Chrome-like values: horizontal
    // identical to inner, vertical ~86px taller (tab bar + toolbar).
    try {
      const outerGetter = (name, value) => {
        const descriptor = Object.getOwnPropertyDescriptor(window, name);
        if (!descriptor || !descriptor.get) return;
        Object.defineProperty(window, name, {
          get: native(descriptor.get, (target, thisArg, args) => { applyNative(target, thisArg, args); return value(); }),
          set: descriptor.set, configurable: true, enumerable: true,
        });
      };
      outerGetter('outerWidth', () => window.innerWidth);
      outerGetter('outerHeight', () => window.innerHeight + 86);
    } catch (_) {}

    // ----- PaymentRequest ----------------------------------------------------------------------
    // Electron has no payment service, so asking fails with UnknownError. Chrome with no payment app
    // answers false, and so does Jancy's engine. A window-only API: no worker can say otherwise.
    try {
      for (const name of ['canMakePayment', 'hasEnrolledInstrument']) {
        const proto = PaymentRequest.prototype;
        if (typeof proto[name] !== 'function') continue;
        proto[name] = native(proto[name], (target, thisArg, args) =>
          applyNative(target, thisArg, args).catch((error) => { if (error && error.name === 'UnknownError') return false; throw error; }));
      }
    } catch (_) {}

    // ----- AudioContext fingerprint noise ----------------------------------------------------
    // Fingerprinters compare the output of an OscillatorNode → DynamicsCompressorNode → AnalyserNode
    // chain across users. The buffer differs by platform/driver, so a stable per-profile noise on
    // the floats returned by getFloatFrequencyData/getFloatTimeDomainData keeps the audio hash
    // distinct per account.
    try {
      const audioNoise = (SEED % 1000) / 1e7; // ~1e-7 range, inaudible but changes the hash
      const noisedBuffers = new WeakSet(); // an own property on the buffer would be visible to the page
      const wrapGetFloat = (proto, name) => {
        if (!proto || typeof proto[name] !== 'function') return;
        proto[name] = native(proto[name], (target, thisArg, args) => {
          applyNative(target, thisArg, args);
          const array = args[0];
          if (array && array.length) {
            for (let i = 0; i < array.length; i++) array[i] = array[i] + audioNoise;
          }
        });
      };
      if (typeof AnalyserNode !== 'undefined') {
        wrapGetFloat(AnalyserNode.prototype, 'getFloatFrequencyData');
        wrapGetFloat(AnalyserNode.prototype, 'getFloatTimeDomainData');
      }
      if (typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype.getChannelData) {
        AudioBuffer.prototype.getChannelData = native(AudioBuffer.prototype.getChannelData, (target, buffer, args) => {
          const data = applyNative(target, buffer, args);
          // Mutate once per buffer so audio playback isn't degraded on repeated reads.
          if (!noisedBuffers.has(buffer)) {
            noisedBuffers.add(buffer);
            for (let i = 0; i < data.length; i += 100) data[i] = data[i] + audioNoise;
          }
          return data;
        });
      }
    } catch (_) {}
`;

// Read on every navigation, including subframes, so changing the setting only needs a reload.
// The isolated-world bridges above stay available in either mode.
// The masking and canvas text come from main (noise-script.js), which gives a worker the same; this
// sandboxed preload cannot load another file itself. Nothing comes back while Native page APIs is on.
// With Native page APIs on, nothing of the page is replaced; window.chrome is only filled in. Electron leaves it
// an empty object, Chrome has loadTimes, csi and app, and Ticketmaster's bot check reads chrome.csi and
// chrome.app on sign-in (traced 2026-12-13). The functions go through the page bridge, so the engine makes
// them: they read `function () { [native code] }` and carry the same properties as Chrome's, with
// Function.prototype.toString untouched. Their answers follow the page's own timing as Chrome's do (measured
// in Chrome 158).
// shortcut: Chrome's four chrome.app functions show their names in that text, these show none; naming them needs an engine patch.
function fillChrome() {
  const navigation = () => performance.getEntriesByType('navigation')[0] || {};
  const seconds = (ms) => (ms ? (performance.timeOrigin + ms) / 1000 : 0); // 0: has not happened yet
  contextBridge.executeInMainWorld({
    func: (loadTimes, csi, getDetails, getIsInstalled, installState, runningState) => {
      const chrome = window.chrome || (window.chrome = {});
      if (chrome.loadTimes) return;
      chrome.loadTimes = loadTimes;
      chrome.csi = csi;
      chrome.app = {
        isInstalled: false, getDetails, getIsInstalled, installState, runningState,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      };
    },
    args: [
      () => {
        const nav = navigation();
        const start = performance.timeOrigin / 1000;
        const h2 = /^h[23]/.test(nav.nextHopProtocol);
        return {
          requestTime: start, startLoadTime: start, commitLoadTime: seconds(nav.responseStart),
          finishDocumentLoadTime: seconds(nav.domContentLoadedEventStart), finishLoadTime: seconds(nav.loadEventStart),
          firstPaintTime: seconds(performance.getEntriesByName('first-paint')[0]?.startTime), firstPaintAfterLoadTime: 0,
          navigationType: { reload: 'Reload', back_forward: 'BackForward' }[nav.type] || 'Other',
          wasFetchedViaSpdy: h2, wasNpnNegotiated: h2, npnNegotiatedProtocol: h2 ? nav.nextHopProtocol : 'unknown',
          wasAlternateProtocolAvailable: false, connectionInfo: nav.nextHopProtocol || 'unknown',
        };
      },
      () => ({ startE: Math.round(performance.timeOrigin), onloadT: Math.round(seconds(navigation().domContentLoadedEventStart) * 1000), pageT: performance.now(), tran: 15 }),
      () => null,
      () => false,
      (answer) => { if (typeof answer === 'function') setTimeout(() => answer('not_installed')); },
      () => 'cannot_run',
    ],
  });
}

const shared = ipcRenderer.sendSync('browser:page-script');
if (shared) webFrame.executeJavaScript(`(() => {${shared.masking}${PAGE_APIS}${shared.canvas}})();`);
else fillChrome();
