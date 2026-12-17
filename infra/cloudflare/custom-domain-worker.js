/**
 * ICSS Bookings — custom domain edge Worker (Cloudflare for SaaS).
 *
 * Runs on the ICSS SaaS zone for every customer hostname (route "*\/*" on the zone that owns
 * CUSTOM_DOMAIN_CNAME_TARGET). It forwards the request to the one fixed ICSS origin and tells the
 * origin which customer hostname was asked for, in headers the origin can verify:
 *
 *   X-ICSS-Custom-Host  the hostname the visitor typed (lower case)
 *   X-ICSS-Client-IP    CF-Connecting-IP
 *   X-ICSS-Origin-Ts    unix seconds
 *   X-ICSS-Origin-Sig   hex HMAC-SHA256(ORIGIN_SECRET, "v1\n{ts}\n{host}\n{ip}")
 *   X-ICSS-Worker-Hop   loop guard
 *
 * The origin (server/middleware/customHost.js) refuses anything that does not verify, decides
 * whether the hostname is a verified, paid-up domain, and fails closed with a 404 otherwise.
 * This Worker never decides who owns a hostname.
 *
 * Settings (wrangler.toml [vars] and secrets):
 *   ORIGIN_HOST     ICSS origin hostname, e.g. "origin.icssbookings.com" (var)
 *   PLATFORM_HOSTS  comma separated hostnames that must never be proxied as customer sites (var)
 *   ORIGIN_SECRET   same value as CUSTOM_DOMAIN_ORIGIN_SECRET on Railway (secret)
 */

const INTERNAL = ['x-icss-custom-host', 'x-icss-client-ip', 'x-icss-origin-ts', 'x-icss-origin-sig', 'x-icss-worker-hop'];
const encoder = new TextEncoder();
let cachedKey = null;
let cachedSecret = null;

async function hmacHex(secret, message) {
  if (!cachedKey || cachedSecret !== secret) {
    cachedKey = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    cachedSecret = secret;
  }
  const signature = await crypto.subtle.sign('HMAC', cachedKey, encoder.encode(message));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function plain(status, text) {
  return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

export default {
  async fetch(request, env) {
    const originHost = String(env.ORIGIN_HOST || '').trim().toLowerCase();
    const secret = String(env.ORIGIN_SECRET || '');
    if (!originHost || secret.length < 32) return plain(503, 'This website is temporarily unavailable.');

    if (request.headers.has('x-icss-worker-hop')) return plain(508, 'Loop detected.');

    const url = new URL(request.url);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const platform = new Set([originHost, ...String(env.PLATFORM_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean)]);
    // ICSS's own hostnames are never treated as customer sites: pass them through untouched.
    if (platform.has(host) || host.endsWith('.icssbookings.com') || host === 'icssbookings.com') return fetch(request);

    const headers = new Headers(request.headers);
    INTERNAL.forEach(name => headers.delete(name));
    const ip = request.headers.get('cf-connecting-ip') || '';
    const ts = String(Math.floor(Date.now() / 1000));
    headers.set('x-icss-custom-host', host);
    headers.set('x-icss-client-ip', ip);
    headers.set('x-icss-origin-ts', ts);
    headers.set('x-icss-origin-sig', await hmacHex(secret, `v1\n${ts}\n${host}\n${ip}`));
    headers.set('x-icss-worker-hop', '1');

    const target = new URL(url.pathname + url.search, `https://${originHost}`);
    const hasBody = !['GET', 'HEAD'].includes(request.method);
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });

    // Pass the origin response through unchanged (redirects included: the origin builds them).
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
  },
};
