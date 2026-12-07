'use strict';

// electron-builder afterPack hook: flips Electron's fuses on the packaged binary so a shipped build
// can't be run as plain Node or load app code from anywhere but the signed asar. This is the
// proportionate hardening for an Electron app — it raises the bar, it does not make the JavaScript
// unreadable (nothing can, since it ships to the user's machine). Runs before electron-builder signs,
// so the real signature is applied over the flipped binary afterward.
//
// Fuses: https://www.electronjs.org/docs/latest/tutorial/fuses

const path = require('node:path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

exports.default = async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const app = packager.appInfo.productFilename;
  const binary = {
    darwin: path.join(appOutDir, `${app}.app`, 'Contents', 'MacOS', app),
    win32: path.join(appOutDir, `${app}.exe`),
    linux: path.join(appOutDir, app),
  }[electronPlatformName];
  if (!binary) return;

  await flipFuses(binary, {
    version: FuseVersion.V1,
    // Flipping breaks the macOS signature; re-sign ad-hoc now so the app still launches even if no
    // real identity signs it afterward. electron-builder re-signs over this when an identity is set.
    resetAdHocDarwinSignature: electronPlatformName === 'darwin',
    // Closes the ELECTRON_RUN_AS_NODE hole: the packaged app can no longer be run as a bare Node
    // process to read its internals or step around the license check.
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    // Load app code only from the asar, not an unpacked directory swapped in beside it.
    // (Embedded asar integrity validation is left off: it can block launch on a platform that
    // mishandles the embedded hash, and it couldn't be verified on Windows from here.)
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    // Cookies on disk are encrypted with the OS keychain rather than stored in the clear.
    [FuseV1Options.EnableCookieEncryption]: true,
  });

  process.stdout.write(`fuses: hardened ${electronPlatformName} build (${path.basename(binary)})\n`);
};
