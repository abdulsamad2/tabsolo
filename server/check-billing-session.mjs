import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './billing-identity' && context.parentURL?.endsWith('/server/src/index.ts')) {
      return nextResolve('./billing-identity.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const { default: app } = await import('./src/index.ts');

const key = 'TS-ABCD-EFGH-JKLM';
const env = {
  ADMIN_TOKEN: 'test-admin',
  POLAR_ACCESS_TOKEN: 'test-polar',
  POLAR_PRODUCT_ID: 'test-product',
  POLAR_API: 'https://polar.example',
  DB: { prepare: () => ({ bind: (input) => ({ first: async () => input === key ? { polar_customer_id: 'team' } : null }) }) },
};
let sessions = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-polar');
  if (url.endsWith('/v1/customers/team')) return Response.json({ id: 'team', type: 'team', email: 'company@example.com' });
  if (url.includes('/v1/customers/team/members?')) return Response.json({
    items: [
      { id: 'owner', customer_id: 'team', email: 'owner@example.com', role: 'owner' },
      { id: 'manager', customer_id: 'team', email: 'billing@example.com', role: 'billing_manager' },
      { id: 'member', customer_id: 'team', email: 'member@example.com', role: 'member' },
    ],
    pagination: { max_page: 1 },
  });
  if (url.endsWith('/v1/customer-sessions/')) {
    sessions++;
    assert.deepEqual(JSON.parse(init.body), { customer_id: 'team', member_id: 'manager' });
    assert.equal(new Headers(init.headers).get('polar-version'), '2026-10');
    return Response.json({ token: 'test-session', expires_at: '2099-01-01T00:00:00Z' });
  }
  throw new Error(`Unexpected request: ${url}`);
};
try {
  const call = (body, auth = 'test-admin') => app.request('/admin/billing-session', {
    method: 'POST',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, env);
  assert.equal((await call({ key, email: 'billing@example.com' }, 'wrong')).status, 403);
  assert.equal((await call({ key: 'bad', email: 'billing@example.com' })).status, 400);
  assert.equal((await call({ key: 'TS-NNNN-NNNN-NNNN', email: 'billing@example.com' })).status, 404);
  assert.equal((await call({ key, email: 'member@example.com' })).status, 403);
  assert.equal((await call({ key, email: 'billing@example.com', inspect: true })).status, 200);
  assert.equal(sessions, 0, 'identity checks must not create sessions');
  const result = await call({ key, email: 'billing@example.com' });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).token, 'test-session');
  assert.equal(sessions, 1);
  console.log('billing session checks passed');
} finally {
  globalThis.fetch = originalFetch;
}
