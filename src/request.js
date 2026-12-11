'use strict';

const { net } = require('electron');

/**
 * GETs `url` through a session, and so through its proxy, answering the proxy's login with `proxy`'s
 * credentials. `session.fetch` cannot do this: no login event reaches it, so an authenticated proxy
 * always answers it 407. Resolves { status, url (after redirects), text }; rejects on a network error
 * or after `timeout` ms.
 */
function requestVia(ses, url, proxy, timeout = 6000) {
  return new Promise((resolve, reject) => {
    let request;
    let finalURL = url;
    const timer = setTimeout(() => { request?.abort(); reject(new Error('timeout')); }, timeout);
    const fail = (error) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); };
    try {
      request = net.request({ url, session: ses, useSessionCookies: true, redirect: 'follow' });
    } catch (error) {
      return fail(error);
    }
    request.on('login', (authInfo, callback) => {
      if (authInfo.isProxy && proxy?.username) callback(proxy.username, proxy.password ?? '');
      else callback();
    });
    request.on('redirect', (_status, _method, redirectURL) => { finalURL = redirectURL; });
    request.on('response', (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => {
        clearTimeout(timer);
        const date = [].concat(response.headers?.date ?? [])[0];
        resolve({ status: response.statusCode, url: finalURL, text, serverDateMs: Date.parse(date) || null });
      });
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end();
  });
}

module.exports = { requestVia };
