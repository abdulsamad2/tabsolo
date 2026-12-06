import assert from 'node:assert/strict';
import { findBillingIdentity } from './src/billing-identity.ts';

const member = (id, email, role, customer_id = 'team') => ({ id, email, role, customer_id });
const getTeam = async (path) => {
  if (path === '/v1/customers/team') return { id: 'team', type: 'team', email: 'company@example.com' };
  if (path.includes('page=1&')) return { items: [member('other', 'other@example.com', 'owner')], pagination: { max_page: 2 } };
  return { items: [member('billing', 'BILLING@example.com', 'billing_manager'), member('member', 'user@example.com', 'member')], pagination: { max_page: 2 } };
};
assert.deepEqual(await findBillingIdentity(getTeam, 'team', 'billing@example.com'), { customerId: 'team', memberId: 'billing' });
assert.equal(await findBillingIdentity(getTeam, 'team', 'user@example.com'), null);
assert.equal(await findBillingIdentity(getTeam, 'team', 'company@example.com'), null);
const individual = async () => ({ id: 'individual', type: 'individual', email: 'buyer@example.com' });
assert.deepEqual(await findBillingIdentity(individual, 'individual', 'Buyer@Example.com'), { customerId: 'individual' });
assert.equal(await findBillingIdentity(individual, 'individual', 'other@example.com'), null);
await assert.rejects(() => findBillingIdentity(async () => ({ id: 'other', type: 'individual', email: 'buyer@example.com' }), 'individual', 'buyer@example.com'));
console.log('billing identity checks passed');
