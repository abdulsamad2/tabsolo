'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signInURL } = require('../src/sign-in');

test('signInURL matches ticket-site login hosts and paths, not event pages', () => {
  assert.equal(signInURL('https://auth.ticketmaster.com/as/authorization.oauth2?client_id=abc'), true);
  assert.equal(signInURL('https://identity.ticketmaster.com/exchange'), true);
  assert.equal(signInURL('https://www.axs.com/customer/account/login'), true);
  assert.equal(signInURL('https://seatgeek.com/login'), true);
  assert.equal(signInURL('https://www.stubhub.com/login'), true);
  assert.equal(signInURL('https://accounts.google.com/v3/signin'), true);
  assert.equal(signInURL('https://www.ticketmaster.com/member'), false);
  assert.equal(signInURL('https://www.ticketmaster.com/event/123'), false);
  assert.equal(signInURL('https://www.ticketmaster.com/'), false);
  assert.equal(signInURL('about:blank'), false);
  assert.equal(signInURL(''), false);
});
