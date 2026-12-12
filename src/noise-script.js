'use strict';

// Script text for a page and for its workers, so both draw the same canvas picture and a replaced
// function reads as native in both. Main owns it because it has two readers: a page gets it through the
// preload (sandboxed, so it cannot load this file itself), and a worker gets it from the debugger while
// it is held at its first statement (prepareChildTarget in main.js). Both run it with the session's seed.

// MASKING is what lets a replaced function still read as native; the rest uses its helpers.
const MASKING = `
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
    try { maskRealm(globalThis); } catch (_) {}
`;

// CANVAS_NOISE expects SEED and MASKING's helpers in scope.
const CANVAS_NOISE = `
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
    // (2) toDataURL/toBlob/convertToBlob also route through a scratch canvas with LSB flips as a backstop.
    // An element's canvas and an OffscreenCanvas (in the page or in a worker) get the same treatment:
    // Chrome draws the same picture on all of them, so one that differs reads as tampering.
    const contexts = [globalThis.CanvasRenderingContext2D, globalThis.OffscreenCanvasRenderingContext2D].filter(Boolean).map((type) => type.prototype);
    for (const proto of contexts) try {
      // Capture the native fillRect BEFORE wrapping it — otherwise stampSeed's own ctx.fillRect
      // resolves to the wrapper, which calls stampSeed again, which calls fillRect again, …
      // until Chrome throws stack-overflow on every canvas draw.
      const nativeFillRect = proto.fillRect;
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
      wrap(proto, 'fillText');
      wrap(proto, 'strokeText');
      wrap(proto, 'fillRect');
    } catch (_) {}

    // Backstop LSB-flip path for toDataURL / toBlob.
    const noiseCanvasPixels = (sourceCanvas) => {
      const w = sourceCanvas.width, h = sourceCanvas.height;
      if (w === 0 || h === 0) return sourceCanvas;
      // The copy is the kind of canvas the original is, so the native encoder accepts it.
      const offscreen = typeof OffscreenCanvas === 'function' && sourceCanvas instanceof OffscreenCanvas;
      const temp = offscreen ? new OffscreenCanvas(w, h) : document.createElement('canvas');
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
    for (const [type, names] of [[globalThis.HTMLCanvasElement, ['toDataURL', 'toBlob']], [globalThis.OffscreenCanvas, ['convertToBlob']]]) try {
      // A wrong \`this\` must still throw the native's error, so only a real canvas is swapped for its noised copy.
      const noised = (target, thisArg, args) => {
        let source = thisArg;
        if (thisArg instanceof type) { try { source = noiseCanvasPixels(thisArg); } catch (_) {} }
        return applyNative(target, source, args);
      };
      for (const name of names) type.prototype[name] = native(type.prototype[name], noised);
    } catch (_) {}
    for (const proto of contexts) try {
      // getImageData is a less common fingerprint vector but Fp-collect reads it. Only noise when a
      // caller asks for the whole canvas (fingerprint signature) — leaves per-pixel readback paths
      // used by real apps (image editors, cropping) untouched.
      proto.getImageData = native(proto.getImageData, (target, ctx, args) => {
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

`;

// Same gate as the preload's: only a hex seed is ever written into script text.
const workerNoiseScript = (seedHex) => `(() => {${MASKING}
    const SEED = parseInt('${/^[0-9a-f]{1,16}$/i.test(seedHex) ? seedHex : '1'}', 16) || 1;
${CANVAS_NOISE}})();`;

module.exports = { MASKING, CANVAS_NOISE, workerNoiseScript };
