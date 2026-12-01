// The connection settings for TalkNinja's local AI server (docs/ai-gateway.md): the shared secret(s), the Cloudflare
// Access service token, and which gateway URLs are allowed. No network calls, so the heartbeat route can use it
// without reaching a provider. Nothing here is ever sent to a browser.

import { isIP } from 'node:net';
import { secretUsable } from './signing';

export function localAiSecret(): string | null {
  const secret = process.env.LOCAL_AI_SHARED_SECRET;
  return secretUsable(secret) ? secret : null;
}

// The secrets a heartbeat may be signed with: the current one, and the previous one during a rotation
export function localAiSecrets(): string[] {
  return [process.env.LOCAL_AI_SHARED_SECRET, process.env.LOCAL_AI_SHARED_SECRET_PREVIOUS].filter(secretUsable);
}

export function cloudflareAccessHeaders(): Record<string, string> {
  const id = process.env.LOCAL_AI_CF_ACCESS_CLIENT_ID;
  const secret = process.env.LOCAL_AI_CF_ACCESS_CLIENT_SECRET;
  return id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {};
}

// Where a gateway may be (SSRF protection): in production https only, to a host name (never an IP address, localhost
// or an internal name), and, when LOCAL_AI_ALLOWED_HOSTS is set, only those hosts. While developing, http on this
// computer too. Never a path, query, fragment or credentials. Returns the origin, or null.
export function validGatewayUrl(value: unknown, production: boolean, allowedHosts: string | undefined = process.env.LOCAL_AI_ALLOWED_HOSTS): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return null;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (url.protocol === 'http:') return loopback && !production ? url.origin : null;
  if (url.protocol !== 'https:') return null;
  if (production) {
    if (isIP(host) !== 0 || loopback || !host.includes('.') || /\.(local|internal|localhost|lan|home|corp)$/.test(host)) return null;
  }
  const allowed = (allowedHosts ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length > 0 && !allowed.includes(host)) return null;
  return url.origin;
}
