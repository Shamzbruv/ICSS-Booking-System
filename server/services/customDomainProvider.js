/**
 * Custom hostname providers.
 *
 * cloudflare: Cloudflare for SaaS custom hostnames (managed DNS validation + public TLS).
 *   Needs a token scoped to "SSL and Certificates: Edit" on the ICSS zone only.
 * mock: in-memory provider for local development and tests. Refused in production
 *   unless CUSTOM_DOMAIN_ALLOW_MOCK_PROVIDER=true (never set that on the live service).
 *
 * Every provider returns the same normalised shape:
 *   { id, hostname, hostnameStatus, sslStatus, ownership: { type, name, value } | null,
 *     sslRecords: [{ type, name, value }], errors: [string] }
 */
const axios = require('axios');
const crypto = require('node:crypto');
const { getCustomDomainConfig } = require('./customDomainConfig');

function providerError(message, { status = 502, retryable = true, code = null } = {}) {
    return Object.assign(new Error(message), { status, retryable, code, isProviderError: true });
}

function cleanText(value, limit = 300) {
    return String(value || '').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/[A-Za-z0-9_-]{40,}/g, '[redacted]').slice(0, limit);
}

// ── Cloudflare ───────────────────────────────────────────────────────────────

function normaliseCloudflare(result) {
    const ssl = result?.ssl || {};
    const ownership = result?.ownership_verification?.name && result?.ownership_verification?.value
        ? { type: String(result.ownership_verification.type || 'txt').toUpperCase(), name: result.ownership_verification.name, value: result.ownership_verification.value }
        : null;
    const sslRecords = (ssl.validation_records || [])
        .filter(record => record.txt_name && record.txt_value)
        .map(record => ({ type: 'TXT', name: record.txt_name, value: record.txt_value }));
    const errors = [
        ...(result?.verification_errors || []),
        ...(ssl.validation_errors || []).map(error => error.message || error),
    ].map(error => cleanText(error)).filter(Boolean);
    return {
        id: result?.id || null, hostname: result?.hostname || null,
        hostnameStatus: result?.status || 'unknown', sslStatus: ssl.status || 'unknown',
        ownership, sslRecords, errors,
    };
}

function cloudflareProvider(config) {
    const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(config.cloudflare.zoneId)}/custom_hostnames`;
    async function call(method, url, data) {
        try {
            const response = await axios({
                method, url, data, timeout: 15000, maxRedirects: 0,
                headers: { Authorization: `Bearer ${config.cloudflare.apiToken}`, 'Content-Type': 'application/json' },
            });
            if (response.data && response.data.success === false) {
                const first = response.data.errors?.[0];
                throw providerError(cleanText(first?.message || 'Cloudflare rejected the request.'), { status: 502, retryable: false, code: first?.code });
            }
            return response.data;
        } catch (err) {
            if (err.isProviderError) throw err;
            const status = err?.response?.status;
            const first = err?.response?.data?.errors?.[0];
            if (status === 404) throw providerError('Hostname not found at Cloudflare.', { status: 404, retryable: false, code: 'not_found' });
            throw providerError(cleanText(first?.message || 'Cloudflare could not be reached.'), {
                status: 502, retryable: !status || status >= 500 || status === 429, code: first?.code || null,
            });
        }
    }
    return {
        name: 'cloudflare',
        async create(hostname) {
            const body = { hostname, ssl: { method: 'txt', type: 'dv', settings: { min_tls_version: '1.2' } } };
            try {
                return normaliseCloudflare((await call('post', base, body)).result);
            } catch (err) {
                // 1406 = duplicate hostname in our zone (a leftover from an earlier claim). Delete it and
                // create a fresh one so ownership is proven again for the new claim.
                if (err.code !== 1406) throw err;
                const existing = (await call('get', `${base}?hostname=${encodeURIComponent(hostname)}`)).result || [];
                for (const item of existing) await call('delete', `${base}/${encodeURIComponent(item.id)}`).catch(() => {});
                return normaliseCloudflare((await call('post', base, body)).result);
            }
        },
        async get(id) { return normaliseCloudflare((await call('get', `${base}/${encodeURIComponent(id)}`)).result); },
        async remove(id) {
            try { await call('delete', `${base}/${encodeURIComponent(id)}`); }
            catch (err) { if (err.status !== 404) throw err; }
            return true;
        },
    };
}

// ── Mock ─────────────────────────────────────────────────────────────────────

const mockStore = new Map();

function mockProvider() {
    return {
        name: 'mock',
        async create(hostname) {
            const id = `mock-${crypto.randomUUID()}`;
            const token = crypto.randomBytes(12).toString('hex');
            mockStore.set(id, {
                id, hostname, hostnameStatus: 'pending', sslStatus: 'pending_validation', checks: 0,
                ownership: { type: 'TXT', name: `_cf-custom-hostname.${hostname}`, value: token },
                sslRecords: [{ type: 'TXT', name: `_acme-challenge.${hostname}`, value: `mock-${token}` }], errors: [],
            });
            return { ...mockStore.get(id) };
        },
        async get(id) {
            const record = mockStore.get(id);
            if (!record) throw providerError('Hostname not found at mock provider.', { status: 404, retryable: false, code: 'not_found' });
            record.checks += 1;
            // Local demo: becomes active on the second check unless a test pinned the state.
            if (!record.pinned && record.checks >= 2) Object.assign(record, { hostnameStatus: 'active', sslStatus: 'active' });
            return { ...record };
        },
        async remove(id) { mockStore.delete(id); return true; },
    };
}

let override = null;

function getDomainProvider(config = getCustomDomainConfig()) {
    if (override) return override;
    if (config.provider === 'mock') return mockProvider();
    if (config.provider === 'cloudflare') return cloudflareProvider(config);
    throw providerError(`Unknown custom domain provider "${config.provider}".`, { status: 503, retryable: false });
}

module.exports = {
    getDomainProvider, normaliseCloudflare, mockStore,
    _setProviderForTests: provider => { override = provider; },
};
