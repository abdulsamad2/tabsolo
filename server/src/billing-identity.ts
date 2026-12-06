type Customer = { id: string; type: 'individual' | 'team'; email: string };
type Member = { id: string; customer_id: string; email: string; role: 'owner' | 'billing_manager' | 'member' };
type MemberPage = { items: Member[]; pagination: { max_page: number } };

export async function findBillingIdentity(
  get: <T>(path: string) => Promise<T>,
  customerId: string,
  email: string,
): Promise<{ customerId: string; memberId?: string } | null> {
  const normalized = email.trim().toLowerCase();
  const customer = await get<Customer>(`/v1/customers/${encodeURIComponent(customerId)}`);
  if (customer.id !== customerId) throw new Error('Polar returned a different customer');
  if (customer.type === 'individual') {
    return customer.email.trim().toLowerCase() === normalized ? { customerId } : null;
  }
  if (customer.type !== 'team') throw new Error('Unknown Polar customer type');
  for (let page = 1; ; page++) {
    const result = await get<MemberPage>(`/v1/customers/${encodeURIComponent(customerId)}/members?page=${page}&limit=100`);
    if (!Array.isArray(result.items) || !Number.isInteger(result.pagination?.max_page) || result.pagination.max_page < 0) {
      throw new Error('Invalid Polar member list');
    }
    const member = result.items.find((item) =>
      item.customer_id === customerId &&
      item.email.trim().toLowerCase() === normalized &&
      (item.role === 'owner' || item.role === 'billing_manager'),
    );
    if (member) return { customerId, memberId: member.id };
    if (page >= result.pagination.max_page) return null;
  }
}
