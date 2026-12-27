export const sessionTotal = async (store, owner, session_id) => (await store.usage(owner, { group_by: 'session', session_id })).reduce((s, r) => s + r.cost_usd, 0);
