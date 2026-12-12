# TabSolo

**One browser. Every tab its own session.**

TabSolo is a desktop browser for Windows and macOS where every tab has its own cookies, storage
and logins, and its own IP address. Run dozens of accounts side by side, swap a tab to a fresh IP
without logging out, and keep each profile's session exactly where you left it.

[**Download**](https://github.com/abdulsamad2/tabsolo/releases/latest) ·
[Website](https://www.tabsolo.com)

---

## Multi-session features

| | |
|---|---|
| **A session per tab** | Each tab runs in its own Chromium session: separate cookies, local storage, IndexedDB, cache and logins. Open up to 50 isolated tabs at launch. |
| **Shared mode** | Prefer one identity? Launch with a single shared session for every tab. |
| **An IP per tab** | Every tab connects through its own proxy, so each session has its own IP address. |
| **New IP** | On a profile tab, moves the session to a fresh IP and keeps you signed in. On a plain tab, starts a clean session on the next IP and reloads the same page. **New IPs: all** does every tab at once. |
| **Proxy ↔ local IP** | Switch a tab between your own connection and a proxy without reloading or losing its session. You can also launch every tab on your local IP and switch to a proxy only when needed. |
| **Regions** | Tag proxies with a region (`us`, `ca`, `gb`…) or use a gateway with `{country}`, then pick a region per tab. |
| **Profiles** | A saved profile owns a persistent session and keeps a proxy from your start-screen pool pinned to it, so its IP stays the same. Its cookies and logins survive restarts, and every tab you open with it shares them. **🧹 Clear all** wipes every tab and account session (deleted from disk), gives each a new IP and opens the home page. |
| **Duplicate tab** | The same page in a brand-new session, or in the same profile's session for profile tabs. |
| **Pop-ups stay put** | Windows a site opens (sign-in, payment) stay in the opening tab's session and IP. |
| **Private by default** | Plain tab sessions live in memory and disappear when you quit. |

## Proxies

Pick a source on the launch screen:

- **Proxy list:** one per line. Each tab takes the next proxy.
  ```text
  host:port
  host:port:user:pass
  user:pass@host:port
  http://host:port
  socks5://host:port
  us host:port:user:pass      # region tag
  ```
- **Rotating gateway:** host, port, password and a username template. `{session}` becomes a sticky
  id per tab (New IP draws another); `{country}` follows the tab's region, for example
  `user-country-{country}-session-{session}`.
- **Remote list:** a URL that returns a proxy list (optional Bearer token), loaded at launch.
- **Direct:** no proxy; tabs still get separate sessions on your own IP.

HTTP(S) proxies support usernames and passwords. SOCKS5 proxies work without authentication
(Chromium can't authenticate to SOCKS5).

## Login compatibility

Pages get the browser's own page functions: **Settings → Browsing → Native page APIs (login
compatibility)** is on by default, and an install that had it off is switched on once when it updates.
Turning it off injects page API modifications (canvas and audio noise that differs per account, and
`window.chrome`, window-size, payment and iframe overrides) in all tabs, frames and workers after a
reload. A site can notice them: with them on, Ticketmaster's sign-in page ran its bot check a second
time on every load measured (6 of 6), and with them off it ran once, as in Chrome. With them off,
all accounts on one computer draw the same canvas picture and
`PaymentRequest.canMakePayment()` fails where Chrome answers false. Cookies, session isolation,
proxies and clipboard support are the same either way, and so are browser identity and proxy clocks.

What Ticketmaster's bot check reads on its sign-in page (traced on the real page) answers as it does
in Chrome, without replacing any page function:

- **Storage size.** A site is told "what it has stored + 10 GiB", Chrome's answer since version 148.
  Electron by itself tells every site this computer's free disk space to the byte, the same number
  in every tab and account. The answer is set when a frame starts to load and does not grow as the
  page stores more. A temporary tab (no account) keeps its session in memory and still reads a
  memory-sized number, and a computer with less than 10 GiB of free disk still reads its free space. For frames of other sites to get the answer, such a frame keeps one storage
  area whatever page it sits in (third-party storage partitioning is off), as in Chrome before 115.
- **Permissions.** What a new Chrome profile would ask about is refused (camera, microphone,
  location, notifications, MIDI, clipboard reading, fonts, local network, keeping storage for good,
  …); what it allows by itself is allowed (background sync, clipboard writing, sensors). The engine
  can only answer yes or no, so where Chrome says "ask" a page reads "denied", `Notification.permission`
  included. A page can no longer read the clipboard by itself; pasting works as before.
- **Devices.** The device list names no speaker (Chrome names none until a microphone is allowed).
- **`window.chrome`** has Chrome's `loadTimes`, `csi` and `app`, made by the engine itself; their
  answers follow the page's own timing. Chrome's four `chrome.app` functions print their names, these
  print none.

Still different from Chrome, and only an engine build can change it: no Google speech voices, no
built-in passkey support (`isUserVerifyingPlatformAuthenticatorAvailable()` is false), no
`navigator.share`, AC-3 audio reads as playable, and the "ask" permission state above.

Sign-in pages (for example `auth.ticketmaster.com`, `identity.ticketmaster.com`, and a site's
`/login` path) get the same browser identity and proxy clock as every other page. Only the
seat-price network capture is switched off while one is open.

This is not an anti-bot bypass and cannot guarantee that Ticketmaster or another site accepts
an embedded browser. Complete any human-verification challenge yourself. If login still fails,
try the site's supported browser or contact its support. Start sign-in from the site's own
homepage rather than reusing an old OAuth authorization URL.

Every tab reads as Google Chrome in US English (`en-US, en`), whatever language this computer
is set to: the page, its iframes, its workers and the `Accept-Language` header all say the same.
A shared worker is the one exception and lists `en-US` alone.
Requests leave with their headers in Chrome's order: a page load leads with the three client
hints (after a redirect they follow `Sec-Fetch-Dest`), a worker's script and its own requests
carry none, `Accept-Language` follows `Accept-Encoding`, headers a script sets itself sit where
Chrome puts them, and a tab's site icon is asked for the way the page asks for an image. Not
matched: requests a service worker passes on, the detailed client hints a site asks for with
`Accept-CH` (Electron never sends them), and an `XMLHttpRequest` that sets exactly 3, 7 or 15
headers in an order other than alphabetical.
Widevine is present, as in Chrome: a page asking for `com.widevine.alpha` is told it is there. Google's
Widevine module is fetched on a first launch, and a browsing session waits for it (15 seconds at most).
Playing protected video is not set up: that needs the build to be VMP-signed.
Cross-origin iframes get their identity and clock as they appear, without pausing their startup.
A new worker is held for an instant until it has the same settings, then starts; if the page
debugger goes away (for example when DevTools opens), held workers start by themselves.
New tabs also load when proxy-clock matching is disabled.
Sign-in popups adopt Chromium's existing page instead of creating a replacement, preserving
their opener connection, session and proxy. A popup has its identity before its first page; its
proxy clock is applied once that page has loaded.

## Install

Download the latest build from [Releases](https://github.com/abdulsamad2/tabsolo/releases/latest):

- **Windows:** `TabSolo-Setup-<version>.exe` (installer) or `TabSolo-<version>.exe` (portable). If
  SmartScreen warns, choose *More info → Run anyway*.
- **macOS:** `TabSolo-<version>-arm64.dmg` (Apple silicon) or `TabSolo-<version>.dmg` (Intel). The
  build isn't notarised yet: the first time, open TabSolo, close the warning, then go to System Settings → Privacy & Security and click *Open Anyway*.

The Windows version updates itself (on launch and every two hours, installed on restart). On macOS,
download new versions from Releases until the build is signed.

## Development

Requires Node.js 20+.

```bash
npm install
npm start            # run from source
npm test             # unit tests
npm run test:e2e     # Electron end-to-end tests
```

Optional settings for development go in `.env.local`, which is never committed or packaged.
[.env.example](.env.example) lists them.

The engine is the [castlabs build of Electron](https://github.com/castlabs/electron-releases), which adds
Widevine and is otherwise Electron. It is installed from that project's release archive, and
`build.electronDownload.mirror` in `package.json` makes `electron-builder` package the same build. To
update it, install the archive of a newer castlabs release tag; castlabs publishes later than Electron does.

### Building and releasing

```bash
npm run dist:mac     # local macOS build into dist/
npm run dist:win     # local Windows build into dist/
```

To publish an update that installed apps pick up:

1. Bump `version` in `package.json`, then commit and push.
2. Put a GitHub token with `repo` scope in `.env.local` as `GH_TOKEN=…`.
3. Run `npm run release`. It creates a draft release, uploads the macOS and Windows builds and update
   manifests, then publishes the release.

### Website

The website (https://www.tabsolo.com) is a separate Next.js project, deployed on Vercel.
