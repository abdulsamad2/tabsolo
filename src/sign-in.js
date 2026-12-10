'use strict';

// A document whose job is to sign the user in. These pages are not given the page debugger: seat
// prices, the proxy clock and the Chrome identity override all attach it, and a sign-in page that
// is being inspected often never finishes drawing its form. Event pages are not sign-in pages.
const SIGN_IN_HOST = /^(auth|identity|login|signin|sign-in|accounts|secure|sso|oauth|id)\./i;

function signInURL(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (SIGN_IN_HOST.test(parsed.hostname)) return true;
    if (/(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com)$/i.test(parsed.hostname)) return true;
    return /\/(login|signin|sign-in|authorization\.oauth2)(\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

module.exports = { signInURL };
