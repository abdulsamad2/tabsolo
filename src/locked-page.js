'use strict';

// Recognises the pages on which a ticket site says the account can't be used. It only looks at text that
// main.js read from the page; nothing here touches the page.

const ACCOUNT_SITE = /(^|\.)(ticketmaster\.[a-z]{2,3}(\.[a-z]{2})?|axs\.com|seatgeek\.com)$/i;

// Every phrase of a row must be on the page, so an article or a help link that mentions one doesn't count.
const MESSAGES = [
  { reason: 'ID check', phrases: ['to access your account, please verify your identity', 'verify through persona'] },
];

function isAccountSite(url) {
  try { return ACCOUNT_SITE.test(new URL(url).hostname); } catch { return false; }
}

/** Why the account is locked, going by the page's visible text, or null. */
function lockReason(text) {
  const plain = String(text ?? '').toLowerCase().replace(/\s+/g, ' ');
  return MESSAGES.find(({ phrases }) => phrases.every((phrase) => plain.includes(phrase)))?.reason ?? null;
}

module.exports = { isAccountSite, lockReason };
