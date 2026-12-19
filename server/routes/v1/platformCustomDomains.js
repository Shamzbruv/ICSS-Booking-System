/**
 * Platform console — custom domain oversight (/api/v1/platform/custom-domains)
 *
 * Mounted inside the platform router, so every route here already passed
 * authenticate + requirePlatformOwner. Changes that affect a paying business
 * (suspend, disconnect, cancel, complimentary access) are Platform Owner only,
 * need a written reason, and are written to the audit log.
 *
 * Checkout references and PayPal approval links are never returned here.
 */

const express = require('express');
const router = express.Router();
const db = require('../../db/connection');
const { logAudit } = require('../../services/audit');
const billing = require('../../services/customDomainBilling');
const domains = require('../../services/customDomainService');
const jobs = require('../../services/customDomainJobs');
const { getCustomDomainConfig, checkoutConfigProblems, provisioningConfigProblems } = require('../../services/customDomainConfig');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ownerOnly(req, res, next) {
    if (req.user.role !== 'platform_owner') return res.status(403).json({ error: 'Only the Platform Owner can change a business\'s custom domain or add-on.' });
    next();
}

function requireReason(req, res, next) {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 5) return res.status(400).json({ error: 'Please write a reason (at least 5 characters). It is kept in the audit log.' });
    req.reason = reason.slice(0, 500);
    next();
}

function send(res, err) {
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
    if (err.status === 502) return res.status(502).json({ error: err.message });
    console.error('[Platform/CustomDomains]', err.message);
    return res.status(500).json({ error: 'Something went wrong. Nothing was changed.' });
}

async function loadTenant(req, res, next) {
    if (!UUID.test(req.params.tenantId)) return res.status(404).json({ error: 'Business not found.' });
    const { rows } = await db.query(`SELECT id, name, slug, subscription_status, active FROM tenants WHERE id=$1`, [req.params.tenantId]);
    if (!rows[0]) return res.status(404).json({ error: 'Business not found.' });
    req.targetTenant = rows[0];
    next();
}

function audit(req, action, metadata = {}) {
    return logAudit({ tenantId: req.targetTenant?.id || null, userId: req.user.id, action, entity: 'custom_domain', metadata: { ...metadata, reason: req.reason || null }, ipAddress: req.ip });
}

async function detail(tenantId) {
    const [addon, domain, addonEvents, domainEvents] = await Promise.all([
        billing.currentAddon(tenantId),
        domains.currentDomain(tenantId),
        db.query(`SELECT event_type, source, from_status, to_status, amount, currency, created_at FROM tenant_addon_events
                  WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 25`, [tenantId]),
        db.query(`SELECT event_type, source, from_status, to_status, detail, created_at FROM tenant_domain_events
                  WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 25`, [tenantId]),
    ]);
    return {
        addon: billing.publicAddon(addon, { forOwner: true }),
        domain: domains.publicDomain(domain, { forOwner: true }),
        addonEvents: addonEvents.rows,
        domainEvents: domainEvents.rows,
    };
}

// ── Overview ─────────────────────────────────────────────────────────────────

router.get('/', async (req, res) => {
    try {
        const config = getCustomDomainConfig();
        const search = String(req.query.search || '').trim().slice(0, 100);
        const [list, counts] = await Promise.all([
            db.query(`
                SELECT t.id AS tenant_id, t.name AS tenant_name, t.slug, t.subscription_status,
                       a.id AS addon_id, a.status AS addon_status, a.paid_through, a.grace_until, a.comp_until,
                       a.needs_review, a.review_reason, a.last_reconciled_at,
                       d.id AS domain_id, d.hostname, d.status AS domain_status, d.ssl_status, d.dns_status,
                       d.suspended_by_platform, d.last_error, d.last_checked_at, d.activated_at
                  FROM tenants t
                  LEFT JOIN LATERAL (SELECT * FROM tenant_addons x WHERE x.tenant_id=t.id AND x.addon_key='custom_domain'
                                     ORDER BY x.created_at DESC LIMIT 1) a ON TRUE
                  LEFT JOIN LATERAL (SELECT * FROM tenant_domains y WHERE y.tenant_id=t.id AND y.status <> 'released'
                                     ORDER BY y.created_at DESC LIMIT 1) d ON TRUE
                 WHERE (a.id IS NOT NULL OR d.id IS NOT NULL OR t.active = true)
                   AND ($1 = '' OR t.name ILIKE $2 OR t.slug ILIKE $2)
                 ORDER BY COALESCE(a.needs_review, false) DESC, COALESCE(d.updated_at, a.updated_at) DESC NULLS LAST, t.name, t.id
                 LIMIT 200`, [search, `%${search}%`]),
            db.query(`
                SELECT
                  (SELECT COUNT(*) FROM tenant_domains WHERE status='active' AND suspended_by_platform=false)::int AS live,
                  (SELECT COUNT(*) FROM tenant_domains WHERE status IN ('pending_dns','verifying'))::int AS pending,
                  (SELECT COUNT(*) FROM tenant_domains WHERE status='error')::int AS errors,
                  (SELECT COUNT(*) FROM tenant_domains WHERE status='disabled')::int AS disabled,
                  (SELECT COUNT(*) FROM tenant_addons WHERE status IN ('active','past_due'))::int AS paying,
                  (SELECT COUNT(*) FROM tenant_addons WHERE status='past_due')::int AS past_due,
                  (SELECT COUNT(*) FROM tenant_addons WHERE status='complimentary')::int AS complimentary,
                  (SELECT COUNT(*) FROM tenant_addons WHERE needs_review)::int AS needs_review`),
        ]);
        res.json({
            config: {
                enabled: config.enabled,
                provider: config.provider,
                priceUsd: config.priceUsd,
                priceJmd: config.priceJmd,
                graceDays: config.graceDays,
                autoCancelWhenBaseEnds: config.autoCancelWhenBaseEnds,
                checkoutProblems: checkoutConfigProblems(config),
                provisioningProblems: provisioningConfigProblems(config),
            },
            counts: counts.rows[0],
            tenants: list.rows,
        });
    } catch (err) { send(res, err); }
});

router.get('/tenants/:tenantId', loadTenant, async (req, res) => {
    try { res.json({ tenant: req.targetTenant, ...(await detail(req.targetTenant.id)) }); }
    catch (err) { send(res, err); }
});

// ── Safe actions (any platform admin) ────────────────────────────────────────

router.post('/tenants/:tenantId/reconcile', loadTenant, async (req, res) => {
    try {
        const addon = await billing.currentAddon(req.targetTenant.id);
        if (!addon || !addon.external_subscription_id) return res.status(404).json({ error: 'There is no PayPal subscription to check.' });
        await billing.reconcileAddon(addon.id, { source: 'platform', actorUserId: req.user.id });
        await audit(req, 'custom_domain.platform_reconcile');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/recheck', loadTenant, async (req, res) => {
    try {
        const domain = await domains.currentDomain(req.targetTenant.id);
        if (!domain) return res.status(404).json({ error: 'This business has no custom domain.' });
        await domains.refreshDomain(domain.id, { source: 'platform', actorUserId: req.user.id });
        await audit(req, 'custom_domain.platform_recheck', { hostname: domain.hostname });
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/clear-review', loadTenant, requireReason, async (req, res) => {
    try {
        const { rowCount } = await db.query(`UPDATE tenant_addons SET needs_review=false, review_reason=NULL, updated_at=NOW()
                                             WHERE tenant_id=$1 AND needs_review`, [req.targetTenant.id]);
        if (!rowCount) return res.status(404).json({ error: 'Nothing is waiting for review.' });
        await audit(req, 'custom_domain.review_cleared');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/maintenance', ownerOnly, async (req, res) => {
    try {
        const result = await jobs.runCustomDomainMaintenance();
        await logAudit({ tenantId: null, userId: req.user.id, action: 'custom_domain.maintenance_run', entity: 'custom_domain', metadata: result || {} });
        res.json({ ok: true, result });
    } catch (err) { send(res, err); }
});

// ── Owner-only overrides ─────────────────────────────────────────────────────

router.post('/tenants/:tenantId/suspend', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        await domains.setPlatformSuspension({ tenantId: req.targetTenant.id, suspended: true, reason: req.reason, actor: req.user });
        await audit(req, 'custom_domain.platform_suspend');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/resume', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        await domains.setPlatformSuspension({ tenantId: req.targetTenant.id, suspended: false, reason: req.reason, actor: req.user });
        await audit(req, 'custom_domain.platform_resume');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/disconnect', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        const released = await domains.disconnectDomain({ tenantId: req.targetTenant.id, actor: req.user, reason: req.reason, source: 'platform' });
        if (!released) return res.status(404).json({ error: 'This business has no custom domain.' });
        await audit(req, 'custom_domain.platform_disconnect', { hostname: released.hostname });
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/cancel-addon', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the cancellation.' });
        await billing.cancelAddon({ tenant: req.targetTenant, user: req.user, reason: req.reason, source: 'platform' });
        await audit(req, 'custom_domain.platform_cancel');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/complimentary', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        await billing.grantComplimentary({ tenantId: req.targetTenant.id, days: req.body?.days, reason: req.reason, actor: req.user });
        await audit(req, 'custom_domain.complimentary_granted', { days: Number(req.body?.days) });
        await domains.resumeDomainsForTenant(req.targetTenant.id).catch(() => {});
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

router.post('/tenants/:tenantId/complimentary/end', ownerOnly, loadTenant, requireReason, async (req, res) => {
    try {
        await billing.endComplimentary({ tenantId: req.targetTenant.id, reason: req.reason, actor: req.user });
        await audit(req, 'custom_domain.complimentary_ended');
        res.json(await detail(req.targetTenant.id));
    } catch (err) { send(res, err); }
});

module.exports = router;
