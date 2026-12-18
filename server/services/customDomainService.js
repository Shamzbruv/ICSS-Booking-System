/**
 * Custom domain lifecycle: claim → provider registration → DNS/TLS checks → active → disabled/released.
 *
 * A domain is publicly routable only when ALL of these hold:
 *   status = 'active' (provider ownership + TLS active and DNS points at us at the last check),
 *   not suspended by the platform owner, the business is active, and the add-on covers routing.
 * Routing re-checks the add-on on every cache refresh, so billing changes take effect within a minute.
 */
const dns = require('node:dns');
const db = require('../db/connection');
const { logAudit } = require('./audit');
const { getCustomDomainConfig, provisioningConfigProblems } = require('./customDomainConfig');
const { normalizeHostname } = require('./customDomainHostname');
const { getDomainProvider } = require('./customDomainProvider');
const billing = require('./customDomainBilling');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const LIVE_STATUSES = ['pending_dns', 'verifying', 'active', 'error', 'disabled'];
const SSL_FAILURES = new Set(['validation_timed_out', 'issuance_timed_out', 'deployment_timed_out', 'deleted', 'expired', 'backup_issued']);
const HOSTNAME_FAILURES = new Set(['blocked', 'moved', 'deleted']);

function httpError(status, message, extra = {}) {
    return Object.assign(new Error(message), { status, ...extra });
}

// ── DNS ──────────────────────────────────────────────────────────────────────

async function withTimeout(promise, ms) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' })), ms); })]); }
    finally { clearTimeout(timer); }
}

function resolver() {
    const instance = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
    if (process.env.CUSTOM_DOMAIN_DNS_SERVERS) instance.setServers(process.env.CUSTOM_DOMAIN_DNS_SERVERS.split(',').map(item => item.trim()).filter(Boolean));
    return instance;
}

let dnsOverride = null;

/** Does the hostname point at our CNAME target? Also reports what it points at instead. */
async function checkDns(hostname, target) {
    if (dnsOverride) return dnsOverride(hostname, target);
    const lookup = resolver();
    const clean = value => String(value || '').toLowerCase().replace(/\.$/, '');
    let cnames = [];
    try { cnames = (await withTimeout(lookup.resolveCname(hostname), 5000)).map(clean); }
    catch (err) { if (!['ENODATA', 'ENOTFOUND', 'ENOTIMP', 'ESERVFAIL', 'ETIMEOUT', 'EREFUSED'].includes(err.code)) throw err; }
    if (cnames.includes(target)) return { ok: true, found: cnames, via: 'cname' };
    // Some DNS hosts "flatten" the CNAME. Accept it when the addresses match the target's exactly.
    const addresses = async name => {
        const results = await Promise.allSettled([withTimeout(lookup.resolve4(name), 5000), withTimeout(lookup.resolve6(name), 5000)]);
        return results.flatMap(result => (result.status === 'fulfilled' ? result.value : [])).sort();
    };
    const [mine, theirs] = await Promise.all([addresses(hostname), target ? addresses(target) : []]);
    if (mine.length && theirs.length && mine.every(address => theirs.includes(address))) return { ok: true, found: cnames.length ? cnames : mine, via: 'address' };
    return { ok: false, found: cnames.length ? cnames : mine, via: null };
}

// ── Cache for public routing ─────────────────────────────────────────────────

const routeCache = new Map();
const baseCache = new Map();
const ROUTE_TTL = 60 * 1000;

function invalidateDomainCache(hostname = null) {
    if (hostname) routeCache.delete(hostname);
    else routeCache.clear();
    baseCache.clear();
}

/** Exact verified hostname → { domainId, hostname, tenantId, slug } or null. Fails closed. */
async function findRoutableDomain(hostname) {
    const key = String(hostname || '').toLowerCase();
    const cached = routeCache.get(key);
    if (cached && Date.now() - cached.at < ROUTE_TTL) return cached.value;
    let value = null;
    const { rows } = await db.query(
        `SELECT d.id, d.hostname, d.tenant_id, t.slug, t.active, t.subscription_status, t.custom_domain_included, t.paypal_subscription_id
         FROM tenant_domains d JOIN tenants t ON t.id = d.tenant_id
         WHERE d.hostname = $1 AND d.status = 'active' AND d.suspended_by_platform = false LIMIT 1`, [key]);
    if (rows[0]) {
        const addon = await billing.currentAddon(rows[0].tenant_id);
        if (billing.entitlementFor(rows[0], addon).entitled) {
            value = { domainId: rows[0].id, hostname: rows[0].hostname, tenantId: rows[0].tenant_id, slug: rows[0].slug };
        }
    }
    routeCache.set(key, { value, at: Date.now() });
    return value;
}

/**
 * Public base URL for a business's website: "https://www.business.com" when its domain is live,
 * otherwise "https://icssbookings.com/<slug>". Never derived from a request's Host header.
 */
async function tenantSiteBase(tenant) {
    const config = getCustomDomainConfig();
    const fallback = `${config.platformOrigin}/${encodeURIComponent(tenant.slug)}`;
    if (!config.enabled || !tenant?.id) return fallback;
    const cached = baseCache.get(tenant.id);
    if (cached && Date.now() - cached.at < ROUTE_TTL) return cached.value;
    let value = fallback;
    try {
        const { rows } = await db.query(`SELECT hostname FROM tenant_domains WHERE tenant_id=$1 AND status='active' AND suspended_by_platform=false AND is_primary LIMIT 1`, [tenant.id]);
        if (rows[0]) {
            const route = await findRoutableDomain(rows[0].hostname);
            if (route && route.tenantId === tenant.id) value = `https://${route.hostname}`;
        }
    } catch (err) { console.error('[CustomDomain/Base]', err.message); }
    baseCache.set(tenant.id, { value, at: Date.now() });
    return value;
}

/** Absolute URL for one page of a business's website (home, about, gallery, book, shop, order). */
async function tenantPageUrl(tenant, page = 'home', suffix = '') {
    const base = await tenantSiteBase(tenant);
    return `${base}${page === 'home' ? '' : '/' + page}${suffix}`;
}

// ── History ──────────────────────────────────────────────────────────────────

async function recordDomainEvent(client, domain, { source, eventType, fromStatus = null, toStatus = null, detail = {}, actorUserId = null }) {
    await client.query(
        `INSERT INTO tenant_domain_events (domain_id, tenant_id, source, event_type, from_status, to_status, detail, actor_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [domain.id, domain.tenant_id, source, eventType, fromStatus, toStatus, JSON.stringify(detail || {}), actorUserId]);
}

// ── Eligibility ──────────────────────────────────────────────────────────────

/** Validate a hostname for this business before payment or connection. Never charges or claims. */
async function checkHostname(tenant, input) {
    const parsed = normalizeHostname(input);
    const { rows } = await db.query(
        `SELECT tenant_id, status, quarantine_until FROM tenant_domains
         WHERE hostname=$1 AND (status <> 'released' OR quarantine_until > NOW()) ORDER BY created_at DESC LIMIT 1`, [parsed.hostname]);
    const claim = rows[0];
    if (claim && claim.tenant_id !== tenant.id) {
        throw httpError(409, claim.status === 'released'
            ? 'This address was recently connected to another ICSS Bookings website. Contact support if it belongs to you.'
            : 'This address is already connected to another ICSS Bookings website. Contact support if it belongs to you.', { code: 'taken' });
    }
    const config = getCustomDomainConfig();
    let current = { ok: false, found: [] };
    try { current = await checkDns(parsed.hostname, config.cnameTarget); } catch { /* DNS is advisory here */ }
    return {
        ...parsed,
        alreadyPointsHere: current.ok,
        existingRecords: current.found,
        warning: !current.ok && current.found.length
            ? `${parsed.displayHostname} already points somewhere (${current.found.slice(0, 3).join(', ')}). If a website is live there now, it will be replaced by your ICSS Bookings site once you change the record. To keep it, use a different address such as book.${parsed.registrableDomain}.`
            : null,
    };
}

// ── Connect / refresh / disconnect ───────────────────────────────────────────

function ensureProvisioningReady() {
    const config = getCustomDomainConfig();
    if (!config.enabled) throw httpError(503, 'Custom domains are not available yet.');
    const problems = provisioningConfigProblems(config);
    if (problems.length) throw httpError(503, 'Custom domain setup is not available right now.', { problems });
    return config;
}

async function connectDomain({ tenant, user, hostname }) {
    const config = ensureProvisioningReady();
    const entitlement = await billing.tenantEntitlement(tenant.id);
    if (!entitlement.entitled) throw httpError(402, 'An active Professional subscription or custom domain add-on is required before connecting a domain.', { code: 'not_entitled' });
    const parsed = (await checkHostname(tenant, hostname));
    let domain;
    try {
        domain = await db.transaction(async client => {
            await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenant.id]);
            const existing = (await client.query(`SELECT * FROM tenant_domains WHERE tenant_id=$1 AND status <> 'released' FOR UPDATE`, [tenant.id])).rows[0];
            if (existing) {
                if (existing.hostname === parsed.hostname) return { ...existing, reused: true };
                throw httpError(409, `Your plan includes one custom domain and ${existing.display_hostname} is already set up. Disconnect it first to use a different address.`, { code: 'slot_used' });
            }
            const created = (await client.query(
                `INSERT INTO tenant_domains (tenant_id, addon_id, hostname, display_hostname, status, provider, dns_target, created_by, next_check_at)
                 VALUES ($1,$2,$3,$4,'pending_dns',$5,$6,$7,NOW()) RETURNING *`,
                [tenant.id, entitlement.addon?.id || null, parsed.hostname, parsed.displayHostname, config.provider, config.cnameTarget, user?.id || null])).rows[0];
            await recordDomainEvent(client, created, { source: 'tenant', eventType: 'claimed', toStatus: 'pending_dns', actorUserId: user?.id || null });
            return created;
        });
    } catch (err) {
        if (err.code === '23505') throw httpError(409, 'This address is already connected to another ICSS Bookings website.', { code: 'taken' });
        throw err;
    }
    if (!domain.provider_hostname_id) domain = await registerWithProvider(domain, { source: 'tenant', actorUserId: user?.id || null });
    await logAudit({ tenantId: tenant.id, userId: user?.id || null, action: 'custom_domain.connect', entity: 'tenant_domain', entityId: domain.id, metadata: { hostname: domain.hostname } });
    return domain;
}

async function registerWithProvider(domain, { source = 'system', actorUserId = null } = {}) {
    const provider = getDomainProvider();
    try {
        const info = await provider.create(domain.hostname);
        const updated = (await db.query(
            `UPDATE tenant_domains SET provider_hostname_id=$2, ownership_status=$3, ssl_status=$4, verification_records=$5,
                last_error=NULL, check_attempts=0, next_check_at=NOW() + interval '1 minute', updated_at=NOW()
             WHERE id=$1 AND status <> 'released' RETURNING *`,
            [domain.id, info.id, info.hostnameStatus, info.sslStatus, JSON.stringify(providerRecords(info))])).rows[0];
        await db.transaction(client => recordDomainEvent(client, domain, { source, eventType: 'provider_registered', detail: { provider: provider.name }, actorUserId }));
        return updated || domain;
    } catch (err) {
        const message = 'We could not register this address with our certificate provider yet. We will retry automatically.';
        const updated = (await db.query(
            `UPDATE tenant_domains SET status='error', last_error=$2, next_check_at=NOW() + interval '15 minutes', updated_at=NOW() WHERE id=$1 RETURNING *`,
            [domain.id, err.retryable === false ? String(err.message).slice(0, 300) : message])).rows[0];
        await db.transaction(client => recordDomainEvent(client, domain, { source, eventType: 'provider_error', fromStatus: domain.status, toStatus: 'error', detail: { error: String(err.message).slice(0, 300) }, actorUserId }));
        return updated || domain;
    }
}

function providerRecords(info) {
    const records = [];
    if (info.ownership && info.hostnameStatus !== 'active') records.push({ purpose: 'ownership', ...info.ownership });
    if (info.sslStatus !== 'active') info.sslRecords.forEach(record => records.push({ purpose: 'certificate', ...record }));
    return records;
}

function nextCheckDelay(status, attempts, ageMs) {
    if (status === 'active') return 6 * HOUR;
    if (status === 'disabled') return 12 * HOUR;
    if (status === 'error') return attempts < 6 ? 30 * MINUTE : 6 * HOUR;
    if (ageMs > 72 * HOUR) return 6 * HOUR;
    return Math.min(60, 2 ** Math.min(attempts, 6)) * MINUTE;
}

function diagnose({ info, dnsResult, target, hostname, wasActive }) {
    const sslErrors = (info?.errors || []).join(' ');
    if (info && HOSTNAME_FAILURES.has(info.hostnameStatus)) return `Our certificate provider reports this address as "${info.hostnameStatus}". Contact support so we can look into it.`;
    if (/caa/i.test(sslErrors)) return `Your domain has a CAA record that blocks our certificate. Ask your domain company to allow "letsencrypt.org" and "pki.goog", or remove the CAA record.`;
    if (info && SSL_FAILURES.has(info.sslStatus)) return `The security certificate could not be issued in time (${info.sslStatus.replace(/_/g, ' ')}). Check the records below, then press "Check again".`;
    if (!dnsResult.ok && dnsResult.found.length) {
        return wasActive
            ? `${hostname} no longer points to ICSS Bookings (it points to ${dnsResult.found.slice(0, 2).join(', ')}), so we paused it. Point it back to ${target}.`
            : `${hostname} points to ${dnsResult.found.slice(0, 2).join(', ')}. Change it to a CNAME pointing to ${target}. If you use Cloudflare, set the record to "DNS only" (grey cloud).`;
    }
    if (!dnsResult.ok) return wasActive
        ? `We can no longer see the DNS record for ${hostname}, so we paused it. Add the CNAME record again.`
        : `We can't see the CNAME record for ${hostname} yet. DNS changes usually show within an hour but can take up to 24 hours.`;
    if (sslErrors) return sslErrors.slice(0, 300);
    return null;
}

/** Re-check one domain with the provider and DNS, update its status, and return the fresh row. */
async function refreshDomain(domainId, { source = 'system', actorUserId = null } = {}) {
    const config = getCustomDomainConfig();
    let domain = (await db.query('SELECT * FROM tenant_domains WHERE id=$1', [domainId])).rows[0];
    if (!domain) throw httpError(404, 'Domain not found.');
    if (domain.status === 'released') return domain;

    const entitlement = await billing.tenantEntitlement(domain.tenant_id);
    let status; let lastError = null; let info = null; let dnsResult = { ok: false, found: [] };
    let records = domain.verification_records;

    if (domain.suspended_by_platform) {
        status = 'disabled'; lastError = domain.disabled_reason || 'Paused by ICSS support.';
    } else if (!entitlement.entitled) {
        status = 'disabled';
        lastError = entitlement.reason === 'base_inactive'
            ? 'Your ICSS Bookings subscription is not active, so the custom domain is paused. Your ICSS link still works once billing is fixed.'
            : 'The custom domain add-on is not active, so this domain is paused. Your ICSS Bookings link still works.';
    } else {
        if (!domain.provider_hostname_id) {
            domain = await registerWithProvider(domain, { source, actorUserId });
            if (!domain.provider_hostname_id) return domain;
        }
        try { info = await getDomainProvider().get(domain.provider_hostname_id); }
        catch (err) {
            if (err.status === 404) {
                await db.query(`UPDATE tenant_domains SET provider_hostname_id=NULL, updated_at=NOW() WHERE id=$1`, [domain.id]);
                status = 'error'; lastError = 'This address was missing at our certificate provider. We will register it again automatically.';
            } else {
                await db.query(`UPDATE tenant_domains SET last_checked_at=NOW(), next_check_at=NOW() + interval '15 minutes', updated_at=NOW() WHERE id=$1`, [domain.id]);
                return (await db.query('SELECT * FROM tenant_domains WHERE id=$1', [domain.id])).rows[0];
            }
        }
        if (info) {
            records = providerRecords(info);
            dnsResult = await checkDns(domain.hostname, config.cnameTarget).catch(() => ({ ok: false, found: [] }));
            const wasActive = domain.status === 'active';
            const ownershipOk = info.hostnameStatus === 'active';
            const sslOk = info.sslStatus === 'active';
            const failed = HOSTNAME_FAILURES.has(info.hostnameStatus) || SSL_FAILURES.has(info.sslStatus);
            if (ownershipOk && sslOk && dnsResult.ok) status = 'active';
            else if (failed || (wasActive && !dnsResult.ok)) status = 'error';
            else status = dnsResult.ok ? 'verifying' : 'pending_dns';
            if (status !== 'active') lastError = diagnose({ info, dnsResult, target: config.cnameTarget, hostname: domain.display_hostname, wasActive });
        }
    }

    const attempts = status === domain.status ? domain.check_attempts + 1 : 0;
    const delay = nextCheckDelay(status, attempts, Date.now() - new Date(domain.created_at).getTime());
    const updated = await db.transaction(async client => {
        const locked = (await client.query('SELECT * FROM tenant_domains WHERE id=$1 FOR UPDATE', [domain.id])).rows[0];
        if (!locked || locked.status === 'released') return locked;
        const row = (await client.query(
            `UPDATE tenant_domains SET status=$2, ownership_status=COALESCE($3, ownership_status), ssl_status=COALESCE($4, ssl_status),
                dns_status=$5, verification_records=$6, last_error=$7, last_checked_at=NOW(), check_attempts=$8,
                next_check_at=NOW() + ($9 || ' milliseconds')::interval,
                verified_at=CASE WHEN $3 = 'active' THEN COALESCE(verified_at, NOW()) ELSE verified_at END,
                activated_at=CASE WHEN $2 = 'active' THEN COALESCE(activated_at, NOW()) ELSE activated_at END,
                disabled_at=CASE WHEN $2 = 'disabled' THEN COALESCE(disabled_at, NOW()) ELSE NULL END,
                disabled_reason=CASE WHEN $2 = 'disabled' THEN $7 WHEN suspended_by_platform THEN disabled_reason ELSE NULL END,
                updated_at=NOW()
             WHERE id=$1 RETURNING *`,
            [locked.id, status, info?.hostnameStatus || null, info?.sslStatus || null, info ? (dnsResult.ok ? 'ok' : (dnsResult.found.length ? 'wrong_target' : 'missing')) : locked.dns_status,
                JSON.stringify(records || []), lastError, attempts, String(delay)])).rows[0];
        if (locked.status !== row.status) {
            await recordDomainEvent(client, locked, { source, eventType: 'status_changed', fromStatus: locked.status, toStatus: row.status, actorUserId, detail: { error: lastError, ssl: info?.sslStatus, hostname: info?.hostnameStatus, dns: dnsResult.found.slice(0, 3) } });
        }
        return row;
    });
    if (updated && updated.status !== domain.status) {
        invalidateDomainCache(domain.hostname);
        await logAudit({ tenantId: domain.tenant_id, userId: actorUserId, action: `custom_domain.${updated.status}`, entity: 'tenant_domain', entityId: domain.id, metadata: { hostname: domain.hostname, from: domain.status, source } });
        if (updated.status === 'active' && !updated.activation_notified_at) await notifyActivated(updated);
        if (domain.status === 'active' && updated.status === 'error') {
            await billing.notifyTenant(domain.tenant_id, 'Custom domain paused', `${domain.display_hostname} stopped pointing to ICSS Bookings, so we paused it. Your ICSS link still works. Open custom domain settings to fix it.`);
        }
    }
    return updated;
}

async function notifyActivated(domain) {
    const claimed = await db.query(`UPDATE tenant_domains SET activation_notified_at=NOW() WHERE id=$1 AND activation_notified_at IS NULL RETURNING id`, [domain.id]);
    if (!claimed.rows.length) return;
    await billing.notifyTenant(domain.tenant_id, 'Your custom domain is live', `https://${domain.display_hostname} now shows your ICSS Bookings website with a secure (https) connection. Your ICSS Bookings link keeps working too.`);
}

/** Release a hostname: remove it from the provider, keep the history, quarantine the name. Idempotent. */
async function disconnectDomain({ tenantId, domainId = null, actor = null, reason = null, source = 'tenant' }) {
    const config = getCustomDomainConfig();
    const { rows } = await db.query(
        `SELECT * FROM tenant_domains WHERE tenant_id=$1 AND status <> 'released' ${domainId ? 'AND id=$2' : ''} LIMIT 1`,
        domainId ? [tenantId, domainId] : [tenantId]);
    const domain = rows[0];
    if (!domain) return null;
    if (domain.provider_hostname_id) {
        try { await getDomainProvider().remove(domain.provider_hostname_id); }
        catch (err) {
            if (err.status !== 404) throw httpError(502, 'Our certificate provider did not confirm the removal. Nothing changed; please try again.');
        }
    }
    const released = await db.transaction(async client => {
        const row = (await client.query(
            `UPDATE tenant_domains SET status='released', released_at=NOW(), provider_hostname_id=NULL,
                quarantine_until=NOW() + ($2 || ' days')::interval, disabled_reason=COALESCE($3, disabled_reason), updated_at=NOW()
             WHERE id=$1 AND status <> 'released' RETURNING *`, [domain.id, String(config.quarantineDays), reason])).rows[0];
        if (row) await recordDomainEvent(client, domain, { source, eventType: 'released', fromStatus: domain.status, toStatus: 'released', actorUserId: actor?.id || null, detail: { reason } });
        return row;
    });
    invalidateDomainCache(domain.hostname);
    await logAudit({ tenantId, userId: actor?.id || null, action: 'custom_domain.disconnect', entity: 'tenant_domain', entityId: domain.id, metadata: { hostname: domain.hostname, reason, source } });
    return released || domain;
}

async function setPlatformSuspension({ tenantId, suspended, reason, actor }) {
    if (!reason || String(reason).trim().length < 5) throw httpError(400, 'A written reason is required.');
    const { rows } = await db.query(
        `UPDATE tenant_domains SET suspended_by_platform=$2, disabled_reason=CASE WHEN $2 THEN $3 ELSE NULL END,
            status=CASE WHEN $2 THEN 'disabled' ELSE status END, next_check_at=NOW(), updated_at=NOW()
         WHERE tenant_id=$1 AND status <> 'released' RETURNING *`, [tenantId, suspended, String(reason).slice(0, 500)]);
    if (!rows[0]) throw httpError(404, 'This business has no custom domain.');
    await db.transaction(client => recordDomainEvent(client, rows[0], { source: 'platform', eventType: suspended ? 'suspended' : 'resumed', actorUserId: actor.id, detail: { reason } }));
    invalidateDomainCache(rows[0].hostname);
    if (!suspended) return refreshDomain(rows[0].id, { source: 'platform', actorUserId: actor.id });
    return rows[0];
}

async function resumeDomainsForTenant(tenantId) {
    const { rows } = await db.query(`SELECT id FROM tenant_domains WHERE tenant_id=$1 AND status IN ('disabled','error','pending_dns','verifying') AND suspended_by_platform=false`, [tenantId]);
    for (const row of rows) await refreshDomain(row.id, { source: 'billing' });
}

// ── Background work ──────────────────────────────────────────────────────────

/** Check domains that are due, a bounded batch at a time. */
async function runDueDomainChecks({ limit = 25 } = {}) {
    const { rows } = await db.query(
        `SELECT id FROM tenant_domains WHERE status <> 'released' AND (next_check_at IS NULL OR next_check_at <= NOW())
         ORDER BY next_check_at NULLS FIRST LIMIT $1`, [limit]);
    let checked = 0;
    for (const row of rows) {
        try { await refreshDomain(row.id, { source: 'monitor' }); checked += 1; }
        catch (err) { console.error('[CustomDomain/Check]', row.id, err.message); }
    }
    return checked;
}

/** Release domains that stayed disabled for billing reasons longer than the configured window. */
async function releaseLongDisabled() {
    const config = getCustomDomainConfig();
    const { rows } = await db.query(
        `SELECT id, tenant_id FROM tenant_domains WHERE status='disabled' AND suspended_by_platform=false
           AND disabled_at < NOW() - ($1 || ' days')::interval LIMIT 25`, [String(config.releaseAfterDays)]);
    for (const row of rows) {
        await disconnectDomain({ tenantId: row.tenant_id, domainId: row.id, source: 'system', reason: `Add-on inactive for ${config.releaseAfterDays} days` })
            .catch(err => console.error('[CustomDomain/Release]', err.message));
    }
    return rows.length;
}

// ── Views ────────────────────────────────────────────────────────────────────

function relativeHost(name, registrable) {
    const clean = String(name || '').replace(/\.$/, '');
    if (registrable && clean.endsWith('.' + registrable)) return clean.slice(0, -(registrable.length + 1));
    return clean === registrable ? '@' : clean;
}

function publicDomain(domain, { forOwner = false } = {}) {
    if (!domain) return null;
    const config = getCustomDomainConfig();
    let registrable = null;
    try { registrable = normalizeHostname(domain.hostname).registrableDomain; } catch { /* stored value predates a rule change */ }
    const records = [];
    if (domain.status !== 'active' && domain.status !== 'released') {
        records.push({ purpose: 'route', type: 'CNAME', name: domain.hostname, host: relativeHost(domain.hostname, registrable), value: domain.dns_target || config.cnameTarget, ok: domain.dns_status === 'ok' });
        (domain.verification_records || []).forEach(record => records.push({ ...record, host: relativeHost(record.name, registrable), ok: false }));
    }
    const view = {
        id: domain.id, hostname: domain.display_hostname, asciiHostname: domain.hostname, registrableDomain: registrable,
        status: domain.status, sslStatus: domain.ssl_status, ownershipStatus: domain.ownership_status, dnsStatus: domain.dns_status,
        records, lastError: domain.last_error, lastCheckedAt: domain.last_checked_at, nextCheckAt: domain.next_check_at,
        activatedAt: domain.activated_at, disabledReason: domain.disabled_reason, suspendedByPlatform: domain.suspended_by_platform,
        siteUrl: domain.status === 'active' ? `https://${domain.display_hostname}` : null, createdAt: domain.created_at,
    };
    if (forOwner) Object.assign(view, { tenantId: domain.tenant_id, provider: domain.provider, providerHostnameId: domain.provider_hostname_id, checkAttempts: domain.check_attempts, releasedAt: domain.released_at, quarantineUntil: domain.quarantine_until });
    return view;
}

async function currentDomain(tenantId) {
    const { rows } = await db.query(`SELECT * FROM tenant_domains WHERE tenant_id=$1 AND status <> 'released' ORDER BY created_at DESC LIMIT 1`, [tenantId]);
    return rows[0] || null;
}

module.exports = {
    LIVE_STATUSES, checkDns, checkHostname, connectDomain, registerWithProvider, refreshDomain, disconnectDomain,
    setPlatformSuspension, resumeDomainsForTenant, runDueDomainChecks, releaseLongDisabled,
    findRoutableDomain, tenantSiteBase, tenantPageUrl, invalidateDomainCache, publicDomain, currentDomain, recordDomainEvent,
    _setDnsForTests: fn => { dnsOverride = fn; },
};
