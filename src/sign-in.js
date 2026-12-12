'use strict';

// A document whose job is to sign the user in. Its network traffic is not read for seat prices (it is
// not a seat map). In every other way it is a page like any other: same identity, same proxy clock.
// Event pages are not sign-in pages.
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
