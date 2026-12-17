// Published OAuth client ids, same table as nougen-fleet-mcp bridges/connectors/staticClients.mjs (#134).
// A client that cannot do dynamic registration (Muse asks for a client ID) uses one of these ids; the
// redirect must be https on one of the listed hosts, or loopback http for nougen-local.
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

export const STATIC_CLIENTS = {
  'nougen-muse': { name: 'Muse', hosts: ['muse.ai', 'www.muse.ai', 'api.muse.ai', 'app.muse.ai'] },
  'nougen-claude': { name: 'Claude', hosts: ['claude.ai', 'claude.com', 'www.claude.ai'] },
  'nougen-chatgpt': { name: 'ChatGPT', hosts: ['chatgpt.com', 'chat.openai.com', 'platform.openai.com'] },
  'nougen-local': { name: 'Local client', hosts: LOOPBACK },
};

export function staticClient(clientId, redirectUri) {
  const entry = Object.hasOwn(STATIC_CLIENTS, clientId) ? STATIC_CLIENTS[clientId] : null;
  if (!entry) return null;
  try {
    const u = new URL(redirectUri);
    const ok = u.protocol === 'https:' ? entry.hosts.includes(u.hostname)
      : u.protocol === 'http:' && LOOPBACK.includes(u.hostname) && entry.hosts === LOOPBACK;
    return ok ? { name: entry.name, uris: [redirectUri] } : null;
  } catch {
    return null;
  }
}

export const publishedClients = () => Object.fromEntries(
  Object.entries(STATIC_CLIENTS).map(([id, { name, hosts }]) => [id, { name, redirect_hosts: hosts }]));
