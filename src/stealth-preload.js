'use strict';

// Unless native-page compatibility is enabled, patches the page's main world before page scripts run.
// Each frame of each WebContentsView loads
// this preload (webPreferences.nodeIntegrationInSubFrames = true in main.js), so iframes get the same
// stealth as the top document — bot.sannysoft's HEADCHR_IFRAME check reads window.chrome on iframes.
//
// Sandbox-friendly: only `webFrame` is used, which is available in a sandboxed preload with context
// isolation. If a define throws, the rest still runs.

const { webFrame, ipcRenderer } = require('electron');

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

// On a sign-in page the CDP overrides are absent (debugger detached), so main hands us the proxy's
// timezone and the Google Chrome identity to reapply in JS (see the Timezone and Identity sections
// below). Both empty on every other page, where the clean CDP overrides already apply. The zone is
// validated to an IANA id and the identity embedded as JSON.parse('…') so neither can break out of the
// injected string literal.
let signinZone = '';
let uaExpr = 'null';
try {
  const id = ipcRenderer.sendSync('browser:signin-identity');
  if (id && typeof id === 'object') {
    if (typeof id.zone === 'string' && /^[A-Za-z0-9+_/-]{1,64}$/.test(id.zone)) signinZone = id.zone;
    if (id.ua && Array.isArray(id.ua.brands)) {
      const json = JSON.stringify(id.ua).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      uaExpr = `JSON.parse('${json}')`;
    }
  }
} catch (_) {}

// Read on every navigation, including subframes, so changing the setting only needs a reload.
// The isolated-world bridges above stay available in either mode.
if (!ipcRenderer.sendSync('browser:native-page-apis')) webFrame.executeJavaScript(`
  (() => {
    const SEED = parseInt('${seedHex}', 16) || 1;
    // ----- Native-looking toString plumbing -----------------------------------------------------
    // Chrome's getters stringify as "function get <name>() { [native code] }". A naive patch leaves
    // our fake getters as "() => false", which fp-collect prints under navigatorPrototype and uses as
    // a tell. Proxying Function.prototype.toString lets our fakes return the native string instead.
    const nativeLabels = new WeakMap();
    // Native functions also carry their name ("get language", "getParameter"); an empty name is a tell.
    const asNative = (fn, label) => {
      nativeLabels.set(fn, label);
      try { Object.defineProperty(fn, 'name', { value: label.slice('function '.length, label.indexOf('(')) }); } catch (_) {}
      return fn;
    };
    // A page can fetch a pristine Function.prototype.toString from a blank iframe and apply it to our
    // fakes, so every same-origin realm gets the same masking proxy (built from that realm's own
    // toString, so it still passes instanceof checks there).
    // When a wrapped native throws (toString on a non-function, fillRect on a plain object), the stack
    // would show our apply trap ("at Object.apply (<anonymous>:…)") under the native frame: a tell.
    const applyNative = (target, thisArg, args) => {
      try {
        return Reflect.apply(target, thisArg, args);
      } catch (error) {
        try { error.stack = String(error.stack).split('\\n').filter((line) => !/^\\s+at (Object\\.apply|Proxy\\.\\w+|applyNative) \\(<anonymous>/.test(line)).join('\\n'); } catch (_) {}
        throw error;
      }
    };
    // Wraps a native in a Proxy, so name, length and prototype stay the native's and a wrong \`this\`
    // still throws the native's "Illegal invocation" (the handler must call the original).
    const native = (original, handler) => {
      const proxy = new Proxy(original, { apply: handler });
      nativeLabels.set(proxy, 'function ' + original.name + '() { [native code] }');
      return proxy;
    };
    const maskedRealms = new WeakSet();
    const maskRealm = (win) => {
      if (!win || maskedRealms.has(win)) return;
      maskedRealms.add(win);
      const original = win.Function.prototype.toString;
      const proxy = new win.Proxy(original, {
        apply(target, thisArg, args) {
          if (thisArg && nativeLabels.has(thisArg)) return nativeLabels.get(thisArg);
          return applyNative(target, thisArg, args);
        },
      });
      nativeLabels.set(proxy, 'function toString() { [native code] }');
      win.Function.prototype.toString = proxy;
    };
    try { maskRealm(window); } catch (_) {}

    // ----- window.chrome.* ---------------------------------------------------------------------
    // Stock Chrome on a regular page exposes chrome.app, chrome.csi, chrome.loadTimes and chrome.runtime
    // (chrome.webstore went in Chrome 76). The methods are callable but mostly inert without an extension context.
    try {
      if (!window.chrome) window.chrome = {};
      const chrome = window.chrome;
      if (!chrome.runtime) chrome.runtime = {};
      const runtime = chrome.runtime;
      if (!runtime.OnInstalledReason) runtime.OnInstalledReason = { INSTALL: 'install', UPDATE: 'update', CHROME_UPDATE: 'chrome_update', SHARED_MODULE_UPDATE: 'shared_module_update' };
      if (!runtime.PlatformOs) runtime.PlatformOs = { MAC: 'mac', WIN: 'win', LINUX: 'linux', ANDROID: 'android', CROS: 'cros', OPENBSD: 'openbsd' };
      if (!runtime.PlatformArch) runtime.PlatformArch = { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' };
      if (!runtime.RequestUpdateCheckStatus) runtime.RequestUpdateCheckStatus = { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' };
      if (typeof runtime.connect !== 'function') runtime.connect = asNative(function connect() {}, 'function connect() { [native code] }');
      if (typeof runtime.sendMessage !== 'function') runtime.sendMessage = asNative(function sendMessage() {}, 'function sendMessage() { [native code] }');
      if (!('id' in runtime)) runtime.id = undefined;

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
      if (typeof chrome.loadTimes !== 'function') {
        const start = Date.now() / 1000;
        chrome.loadTimes = asNative(function loadTimes() {
          return {
            requestTime: start, startLoadTime: start, commitLoadTime: start,
            finishDocumentLoadTime: start, finishLoadTime: start, firstPaintTime: start,
            firstPaintAfterLoadTime: 0, navigationType: 'Other',
            wasFetchedViaSpdy: false, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2',
            wasAlternateProtocolAvailable: false, connectionInfo: 'h2',
          };
        }, 'function loadTimes() { [native code] }');
      }
      if (typeof chrome.csi !== 'function') {
        chrome.csi = asNative(function csi() {
          return { startE: Date.now(), onloadT: Date.now(), pageT: performance.now(), tran: 15 };
        }, 'function csi() { [native code] }');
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

    // ----- Deterministic RNG seeded from this session -----------------------------------------
    // Park–Miller LCG: tiny, deterministic, enough for low-bit noise. The same partition seed
    // produces the same sequence, so every tab under one profile hashes identically on reload.
    let rngState = SEED >>> 0 || 1;
    const nextRng = () => {
      rngState = (Math.imul(rngState, 16807) + 1) >>> 0;
      return rngState;
    };

    // ----- Canvas fingerprint noise ----------------------------------------------------------
    // Fingerprinters draw text/shapes and hash either toDataURL() or getImageData(). Two layers of
    // defense: (1) after each fillText/fillRect/strokeText, stamp an invisible 1×1 pixel at a
    // seed-chosen position with a seed-derived color — this changes the real pixel buffer so even
    // tests that read raw pixels or hash pre-encode content see a different canvas per profile.
    // (2) toDataURL/toBlob also route through a scratch canvas with LSB flips as a backstop.
    try {
      // Capture the native fillRect BEFORE wrapping it — otherwise stampSeed's own ctx.fillRect
      // resolves to the wrapper, which calls stampSeed again, which calls fillRect again, …
      // until Chrome throws stack-overflow on every canvas draw.
      const nativeFillRect = CanvasRenderingContext2D.prototype.fillRect;
      const stampSeed = (ctx) => {
        try {
          const canvas = ctx && ctx.canvas;
          if (!canvas || !canvas.width || !canvas.height) return;
          const savedFill = ctx.fillStyle;
          const savedAlpha = ctx.globalAlpha;
          const x = SEED % canvas.width;
          const y = (SEED >>> 8) % canvas.height;
          const r = SEED & 255;
          const g = (SEED >>> 8) & 255;
          const b = (SEED >>> 16) & 255;
          ctx.globalAlpha = 1;
          ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
          nativeFillRect.call(ctx, x, y, 1, 1);
          ctx.fillStyle = savedFill;
          ctx.globalAlpha = savedAlpha;
        } catch (_) {}
      };
      const wrap = (proto, name) => {
        if (!proto || typeof proto[name] !== 'function') return;
        proto[name] = native(proto[name], (target, thisArg, args) => {
          const result = applyNative(target, thisArg, args);
          stampSeed(thisArg);
          return result;
        });
      };
      wrap(CanvasRenderingContext2D.prototype, 'fillText');
      wrap(CanvasRenderingContext2D.prototype, 'strokeText');
      wrap(CanvasRenderingContext2D.prototype, 'fillRect');
    } catch (_) {}

    // Backstop LSB-flip path for toDataURL / toBlob.
    const noiseCanvasPixels = (sourceCanvas) => {
      const w = sourceCanvas.width, h = sourceCanvas.height;
      if (w === 0 || h === 0) return sourceCanvas;
      const temp = document.createElement('canvas');
      temp.width = w; temp.height = h;
      const tempCtx = temp.getContext('2d');
      if (!tempCtx) return sourceCanvas;
      tempCtx.drawImage(sourceCanvas, 0, 0);
      let image;
      try { image = tempCtx.getImageData(0, 0, w, h); } catch (_) { return sourceCanvas; }
      const data = image.data;
      const pixelCount = (data.length / 4) | 0;
      // Reset per-call so the sequence is stable across repeated toDataURL calls.
      rngState = SEED >>> 0 || 1;
      const flips = Math.min(pixelCount, 32);
      for (let i = 0; i < flips; i++) {
        const idx = (nextRng() % pixelCount) * 4;
        data[idx]     = data[idx]     ^ 1;
        data[idx + 1] = data[idx + 1] ^ 1;
        data[idx + 2] = data[idx + 2] ^ 1;
      }
      tempCtx.putImageData(image, 0, 0);
      return temp;
    };
    try {
      // A wrong \`this\` must still throw the native's error, so only a real canvas is swapped for its noised copy.
      const noised = (target, thisArg, args) => {
        let source = thisArg;
        if (thisArg instanceof HTMLCanvasElement) { try { source = noiseCanvasPixels(thisArg); } catch (_) {} }
        return applyNative(target, source, args);
      };
      HTMLCanvasElement.prototype.toDataURL = native(HTMLCanvasElement.prototype.toDataURL, noised);
      HTMLCanvasElement.prototype.toBlob = native(HTMLCanvasElement.prototype.toBlob, noised);

      // getImageData is a less common fingerprint vector but Fp-collect reads it. Only noise when a
      // caller asks for the whole canvas (fingerprint signature) — leaves per-pixel readback paths
      // used by real apps (image editors, cropping) untouched.
      CanvasRenderingContext2D.prototype.getImageData = native(CanvasRenderingContext2D.prototype.getImageData, (target, ctx, args) => {
        const result = applyNative(target, ctx, args);
        const [sx, sy, sw, sh] = args;
        try {
          if (ctx.canvas && sx === 0 && sy === 0 && sw === ctx.canvas.width && sh === ctx.canvas.height) {
            rngState = SEED >>> 0 || 1;
            const pixelCount = (result.data.length / 4) | 0;
            const flips = Math.min(pixelCount, 32);
            for (let i = 0; i < flips; i++) {
              const idx = (nextRng() % pixelCount) * 4;
              result.data[idx]     = result.data[idx]     ^ 1;
              result.data[idx + 1] = result.data[idx + 1] ^ 1;
              result.data[idx + 2] = result.data[idx + 2] ^ 1;
            }
          }
        } catch (_) {}
        return result;
      });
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

    // ----- Google Chrome identity on sign-in pages -------------------------------------------
    // Login pages are denied the page debugger, so without this navigator.userAgentData reverts to
    // Electron's Chromium brands while the rest of the session reports Google Chrome — the Chrome→Chromium
    // flip at login that sites flag. Main sends the same metadata the CDP override uses; this reports it
    // with no debugger. null (and skipped) on every other page, where the CDP override already applies.
    const UA = ${uaExpr};
    if (UA && Array.isArray(UA.brands)) try {
      const brands = UA.brands;
      const full = {
        architecture: UA.architecture || '', bitness: UA.bitness || '', brands: brands,
        formFactors: UA.formFactors, fullVersionList: UA.fullVersionList || brands,
        mobile: !!UA.mobile, model: UA.model || '', platform: UA.platform || '',
        platformVersion: UA.platformVersion || '', wow64: !!UA.wow64,
        uaFullVersion: (UA.fullVersionList || []).reduce((v, b) => b.brand === 'Google Chrome' ? b.version : v, ''),
      };
      // Give it the real prototype when present so instanceof NavigatorUAData and the [object
      // NavigatorUAData] tag still hold; fall back to a plain object otherwise.
      const proto = (typeof NavigatorUAData !== 'undefined' && NavigatorUAData.prototype) || Object.prototype;
      const uad = Object.assign(Object.create(proto), {
        brands: brands, mobile: !!UA.mobile, platform: UA.platform || '',
        getHighEntropyValues: asNative(function getHighEntropyValues(hints) {
          const out = { brands: brands, mobile: !!UA.mobile, platform: UA.platform || '' };
          (hints || []).forEach((h) => { if (h in full && full[h] !== undefined) out[h] = full[h]; });
          return Promise.resolve(out);
        }, 'function getHighEntropyValues() { [native code] }'),
        toJSON: asNative(function toJSON() { return { brands: brands, mobile: !!UA.mobile, platform: UA.platform || '' }; }, 'function toJSON() { [native code] }'),
      });
      Object.defineProperty(Navigator.prototype, 'userAgentData', {
        get: asNative(function userAgentData() { return uad; }, 'function get userAgentData() { [native code] }'),
        configurable: true, enumerable: true,
      });
    } catch (_) {}

    // ----- Timezone on sign-in pages ---------------------------------------------------------
    // Login pages are deliberately denied the page debugger (an inspected form often never finishes
    // drawing), which also denies them the CDP timezone override every other page gets. Without it the
    // page reads THIS computer's clock, so a US proxy with a non-US clock is a textbook bot signal —
    // captcha, "suspicious activity". Main passes the proxy's zone here only for sign-in pages. Intl,
    // the toLocale* methods, getTimezoneOffset and the Date string methods are all moved to that zone
    // together so they can't contradict each other. Mirrors clock.js tzOffsetMinutes (unit-tested there).
    const TZ = '${signinZone}';
    if (TZ) try {
      const OrigDTF = Intl.DateTimeFormat;
      const partsIn = (date, opts) => new OrigDTF('en-US', Object.assign({ timeZone: TZ }, opts)).formatToParts(date);
      const offsetMinutes = (date) => {
        try {
          const n = (partsIn(date, { timeZoneName: 'longOffset' }).find((p) => p.type === 'timeZoneName') || {}).value || 'GMT';
          const m = n.match(/GMT([+-])(\\d{1,2})(?::(\\d{2}))?/);
          if (!m) return 0;
          const ahead = (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0));
          return -ahead || 0;
        } catch (_) { return 0; }
      };
      const withTZ = (args) => { const o = args[1] ? Object.assign({}, args[1]) : {}; if (!o.timeZone) o.timeZone = TZ; return [args[0], o]; };
      Intl.DateTimeFormat = new Proxy(OrigDTF, {
        construct: (t, a) => Reflect.construct(t, withTZ(a)),
        apply: (t, self, a) => t.apply(self, withTZ(a)),
      });
      for (const nm of ['toLocaleString', 'toLocaleTimeString', 'toLocaleDateString']) {
        if (typeof Date.prototype[nm] === 'function') {
          Date.prototype[nm] = native(Date.prototype[nm], (target, self, a) => applyNative(target, self, withTZ(a)));
        }
      }
      Date.prototype.getTimezoneOffset = native(Date.prototype.getTimezoneOffset, (target, self) => offsetMinutes(self));
      const offStr = (date) => { const o = offsetMinutes(date), a = Math.abs(o), s = o <= 0 ? '+' : '-'; return 'GMT' + s + String((a / 60) | 0).padStart(2, '0') + String(a % 60).padStart(2, '0'); };
      const field = (date) => {
        const p = {};
        for (const part of partsIn(date, { weekday: 'short', year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'long' })) p[part.type] = part.value;
        if (p.hour === '24') p.hour = '00';
        return p;
      };
      const invalid = (self) => !(self instanceof Date) || isNaN(self.getTime());
      Date.prototype.toString = native(Date.prototype.toString, (target, self) => { if (invalid(self)) return applyNative(target, self, []); const p = field(self); return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year + ' ' + p.hour + ':' + p.minute + ':' + p.second + ' ' + offStr(self) + ' (' + (p.timeZoneName || '') + ')'; });
      Date.prototype.toDateString = native(Date.prototype.toDateString, (target, self) => { if (invalid(self)) return applyNative(target, self, []); const p = field(self); return p.weekday + ' ' + p.month + ' ' + p.day + ' ' + p.year; });
      Date.prototype.toTimeString = native(Date.prototype.toTimeString, (target, self) => { if (invalid(self)) return applyNative(target, self, []); const p = field(self); return p.hour + ':' + p.minute + ':' + p.second + ' ' + offStr(self) + ' (' + (p.timeZoneName || '') + ')'; });
    } catch (_) {}

  })();
`);
