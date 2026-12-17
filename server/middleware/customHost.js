/**
 * Custom-domain request handling.
 *
 * How a request is recognised as a custom domain request:
 *  - Cloudflare Worker mode (default): the Worker in front of customer hostnames forwards to the
 *    fixed ICSS origin and adds X-ICSS-Custom-Host, X-ICSS-Client-IP, X-ICSS-Origin-Ts and an
 *    HMAC-SHA256 signature (X-ICSS-Origin-Sig) made with CUSTOM_DOMAIN_ORIGIN_SECRET.
 *    A request with any X-ICSS-* header that does not verify is refused, and the headers are
 *    always removed before the rest of the app runs.
 *  - Direct mode (CUSTOM_DOMAIN_DIRECT_HOST_ROUTING=true, only if hostnames are attached to Railway
 *    directly): the raw Host header is used. X-Forwarded-Host is never trusted.
 *
 * A recognised hostname must be an exact, verified, entitled domain (customDomainService.findRoutableDomain),
 * otherwise the request fails closed with a plain 404: never the ICSS marketing site, never another business.
 *
 * On a custom domain only the business's public website, its assets and a short allow-list of public
 * API endpoints are reachable. Dashboard, platform console and onboarding stay on the ICSS domain.
 */
const crypto = require('node:crypto');
const express = require('express');
const { getCustomDomainConfig, platformHosts } = require('../services/customDomainConfig');
const { findRoutableDomain } = require('../services/customDomainService');

const HEADERS = {
    host: 'x-icss-custom-host', ip: 'x-icss-client-ip', ts: 'x-icss-origin-ts', sig: 'x-icss-origin-sig', hop: 'x-icss-worker-hop',
};
const MAX_SKEW_SECONDS = 300;
const PAGES = new Set(['about', 'gallery', 'book', 'shop', 'order']);
const STATIC_EXT = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm|mp3|json|webmanifest|txt)$/i;

// Public API endpoints a business website needs. Everything else under /api is refused on a custom domain.
const API_ALLOW = [
    ['GET', /^\/api\/v1\/public\/(?:tenant|services)$/],
    ['POST', /^\/api\/v1\/public\/designs$/],
    ['GET', /^\/api\/v1\/availability\/?$/],
    ['POST', /^\/api\/v1\/bookings\/?$/],
    ['POST', /^\/api\/v1\/bookings\/[0-9a-f-]{36}\/verify-payment$/],
    ['GET', /^\/api\/v1\/reviews\/?$/],
    ['POST', /^\/api\/v1\/reviews\/?$/],
    ['GET', /^\/api\/v1\/shop\/(?:public|track)\/?$/],
    ['POST', /^\/api\/v1\/shop\/(?:public\/(?:quote|orders)|track\/(?:paid|cancel))$/],
    ['POST', /^\/api\/v1\/newsletter\/subscribe$/],
    ['ANY', /^\/api\/v1\/manage(?:\/|$)/],
];

function signature(secret, ts, host, ip) {
    return crypto.createHmac('sha256', secret).update(`v1\n${ts}\n${host}\n${ip}`).digest('hex');
}

function safeEqual(a, b) {
    const left = Buffer.from(String(a || ''), 'utf8');
    const right = Buffer.from(String(b || ''), 'utf8');
    return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Verify the Worker's signed headers. Returns { host, ip } or null. */
function verifySignedOrigin(headers, config, now = Date.now()) {
    const host = String(headers[HEADERS.host] || '').trim().toLowerCase();
    const ip = String(headers[HEADERS.ip] || '').trim();
    const ts = String(headers[HEADERS.ts] || '').trim();
    const sig = String(headers[HEADERS.sig] || '').trim().toLowerCase();
    if (!host || !ts || !sig || !/^\d{10}$/.test(ts) || !/^[a-z0-9.-]{3,253}$/.test(host) || ip.length > 64) return null;
    if (Math.abs(now / 1000 - Number(ts)) > MAX_SKEW_SECONDS) return null;
    const secrets = [config.originSecret, config.previousOriginSecret].filter(secret => secret.length >= 32);
    if (!secrets.some(secret => safeEqual(signature(secret, ts, host, ip), sig))) return null;
    return { host, ip: /^[0-9a-f:.]{2,45}$/i.test(ip) ? ip : null };
}

function stripInternalHeaders(req) {
    Object.values(HEADERS).forEach(name => { delete req.headers[name]; });
}

function plainNotFound(res, status = 404) {
    return res.status(status).set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', Vary: 'Host' }).type('html')
        .send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Website not found</title><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;line-height:1.5"><h1>This website isn’t available</h1><p>This address isn’t connected to a website right now. If this is your business, sign in to ICSS Bookings to check your custom domain settings.</p></body></html>');
}

function apiAllowed(method, urlPath) {
    return API_ALLOW.some(([allowed, pattern]) => (allowed === 'ANY' || allowed === method || (allowed === 'GET' && method === 'HEAD') || method === 'OPTIONS') && pattern.test(urlPath));
}

/**
 * @param {{ frontendDist: string, publicDir: string, getSites: () => object, mediaBelongsTo: Function }} deps
 */
function createCustomHostMiddleware({ frontendDist, publicDir, getSites, mediaBelongsTo }) {
    const frontendStatic = express.static(frontendDist, { index: false, redirect: false });
    const publicStatic = express.static(publicDir, { index: false, redirect: false, extensions: false });

    async function serveCustomHost(req, res, next) {
        const route = req.customDomain;
        const config = getCustomDomainConfig();
        const urlPath = req.path;
        res.set('Vary', 'Host');

        if (urlPath.startsWith('/api/')) {
            if (!apiAllowed(req.method, urlPath)) return res.status(404).json({ error: 'Not available on this address.' });
            // Any tenant headers must agree with the domain; tenantResolver enforces the same rule.
            return next();
        }
        if (urlPath === '/admin' || urlPath.startsWith('/admin/') || urlPath === '/platform' || urlPath.startsWith('/platform/')) {
            return res.redirect(302, `${config.platformOrigin}${urlPath.startsWith('/platform') ? '/platform' : '/admin/'}`);
        }
        if (/^\/media\/[0-9a-f-]{36}$/i.test(urlPath)) {
            const owned = await mediaBelongsTo(urlPath.split('/')[2], route.tenantId).catch(() => false);
            return owned ? next() : plainNotFound(res);
        }
        if (urlPath === '/robots.txt') return getSites().hostRobots(req, res, { host: route.hostname });
        if (urlPath === '/sitemap.xml') return getSites().hostSitemap(req, res, { slug: route.slug, host: route.hostname });
        if (urlPath === '/manage') return getSites().hostShell(req, res, { slug: route.slug, host: route.hostname });

        const segments = urlPath.split('/').filter(Boolean);
        if (segments.length === 0) return getSites().renderTenantPage(req, res, { slug: route.slug, page: 'home', host: route.hostname });
        if (segments.length === 1 && (PAGES.has(segments[0]) || segments[0] === 'home')) {
            return getSites().renderTenantPage(req, res, { slug: route.slug, page: segments[0], rawPage: segments[0], host: route.hostname });
        }
        // Old ICSS-style links on the custom domain (/my-slug/book) move to the clean path.
        if (segments[0] === route.slug && segments.length <= 2 && (segments.length === 1 || PAGES.has(segments[1]))) {
            const queryString = req.originalUrl.slice(req.path.length);
            return res.redirect(301, (segments[1] ? '/' + segments[1] : '/') + queryString);
        }
        if (STATIC_EXT.test(urlPath) && !urlPath.includes('..') && (req.method === 'GET' || req.method === 'HEAD')) {
            return frontendStatic(req, res, () => publicStatic(req, res, () => plainNotFound(res)));
        }
        return plainNotFound(res);
    }

    return async function customHost(req, res, next) {
        const config = getCustomDomainConfig();
        const hasSigned = req.headers[HEADERS.host] !== undefined || req.headers[HEADERS.sig] !== undefined;
        let trusted = null;
        if (hasSigned) {
            trusted = verifySignedOrigin(req.headers, config);
            stripInternalHeaders(req);
            if (!trusted) {
                console.warn('[CustomHost] Refused a request with invalid origin signature.');
                return plainNotFound(res, 403);
            }
        } else {
            stripInternalHeaders(req);
        }

        let host = trusted?.host || null;
        if (!host && config.directHostRouting) {
            const raw = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
            const platform = platformHosts();
            if (raw && !platform.has(raw) && !raw.endsWith('.icssbookings.com') && !raw.endsWith('.railway.app') && !raw.endsWith('.railway.internal')) host = raw;
        }
        if (!host) return next();

        if (!config.enabled || platformHosts().has(host)) return plainNotFound(res);
        if (trusted?.ip) Object.defineProperty(req, 'ip', { value: trusted.ip, configurable: true, enumerable: true });

        try {
            const route = await findRoutableDomain(host);
            if (!route) return plainNotFound(res);
            req.customDomain = route;
            return await serveCustomHost(req, res, next);
        } catch (err) {
            console.error('[CustomHost]', err.message);
            return res.status(503).set('Retry-After', '30').type('text').send('This website is temporarily unavailable. Please try again shortly.');
        }
    };
}

module.exports = { createCustomHostMiddleware, verifySignedOrigin, signature, apiAllowed, HEADERS };
