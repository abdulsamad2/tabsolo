'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAccountSite, lockReason } = require('../src/locked-page');

const ID_CHECK = `To access your account, please verify your\n identity.
Provide an official photo ID
Take a live photo to show you are human

Verify Through Persona

Continue Without Verifying
Why Am I Receiving This?`;

test('the ID check page marks the account; pages that only mention it do not', () => {
  assert.equal(lockReason(ID_CHECK), 'ID check');
  assert.equal(lockReason('Sign in. To access your account, please verify your identity with the code we sent.'), null);
  assert.equal(lockReason('Wrong email or password. Verify your identity.'), null);
  assert.equal(lockReason(undefined), null);
});

test('only the three ticket sites are read', () => {
  for (const url of ['https://auth.ticketmaster.com/x', 'https://www.ticketmaster.co.uk/', 'https://www.axs.com/a', 'https://seatgeek.com/']) assert.ok(isAccountSite(url), url);
  for (const url of ['https://ticketmaster.com.evil.example/', 'https://notaxs.com/', 'https://mail.google.com/', 'about:blank', '']) assert.ok(!isAccountSite(url), url);
});
