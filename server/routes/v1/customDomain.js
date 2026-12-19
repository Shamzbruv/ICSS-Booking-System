/**
 * Custom Domain add-on — tenant endpoints (/api/v1/custom-domain).
 *
 * Every route needs a signed-in user of this business (Bearer JWT, so there is no ambient cookie
 * a third-party site could ride: CSRF does not apply). Changes need the business owner role.
 * Prices, plan and currency always come from the server configuration.
 */
const express = require('express');
const router = express.Router();
const { authenticate, requireTenantOwnership, requireWriteAccess } = require('../../middleware/auth');
const { paymentLimiter } = require('../../middleware/rateLimiter');
const { getCustomDomainConfig, checkoutConfigProblems, provisioningConfigProblems } = require('../../services/customDomainConfig');
const billing = require('../../services/customDomainBilling');
const domains = require('../../services/customDomainService');

const viewer = [authenticate, requireTenantOwnership('tenant_admin', 'staff')];
const owner = [authenticate, requireTenantOwnership('tenant_admin'), requireWriteAccess];

function enabledOnly(req, res, next) {
    if (!getCustomDomainConfig().enabled) return res.status(404).json({ error: 'Custom domains are not available yet.' });
    next();
}

function send(res, err, fallback) {
    if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message, code: err.code || null });
    console.error('[CustomDomain]', err.message, err.problems || '');
    return res.status(err.status || 500).json({ error: err.status === 503 || err.status === 502 ? err.message : fallback, code: err.code || null });
}

async function statusPayload(tenant) {
    const config = getCustomDomainConfig();
    const base = {
        enabled: config.enabled,
        requestedAtSignup: tenant.custom_domain_interest === true,
        includedInProfessional: tenant.custom_domain_included === true,
        icssUrl: `${config.platformOrigin}/${tenant.slug}`,
        pricing: {
            addonUsd: config.priceUsd, currency: config.currency, addonJmd: config.priceJmd,
            baseJmd: config.basePriceJmd, totalJmd: config.basePriceJmd + config.priceJmd,
            disclosure: `PayPal charges US$${config.priceUsd.toFixed(2)} every month for the custom domain add-on, separately from your ICSS Bookings plan. The Jamaican-dollar amount on your bank statement depends on your bank's exchange rate and fees, so it can vary from about J$${config.priceJmd.toLocaleString('en-US')}. No trial, setup fee or other charge applies. This fee covers connecting a domain you own, not buying it. Purchase and renew your domain directly with your registrar; ICSS does not sell or register domains.`,
        },
        graceDays: config.graceDays,
        supportEmail: config.supportEmail,
    };
    if (!config.enabled) return base;
    let [entitlement, domain] = await Promise.all([billing.tenantEntitlement(tenant.id), domains.currentDomain(tenant.id)]);
    // While a first payment is pending, opening the page asks PayPal again (at most once a minute).
    const pending = entitlement.addon;
    if (pending && ['pending_approval', 'pending_payment'].includes(pending.status) && pending.external_subscription_id
        && (!pending.last_reconciled_at || Date.now() - new Date(pending.last_reconciled_at).getTime() > 60 * 1000)) {
        try {
            await billing.reconcileAddon(pending.id, { source: 'status' });
            entitlement = await billing.tenantEntitlement(tenant.id);
        } catch (err) { console.warn('[CustomDomain/Status] PayPal check skipped:', err.message); }
    }
    return {
        ...base,
        available: { checkout: tenant.custom_domain_included !== true && checkoutConfigProblems(config).length === 0, connect: provisioningConfigProblems(config).length === 0 },
        cnameTarget: config.cnameTarget,
        entitled: entitlement.entitled,
        entitlementReason: entitlement.reason,
        baseActive: billing.baseAccessActive(tenant),
        addon: billing.publicAddon(entitlement.addon),
        domain: domains.publicDomain(domain),
    };
}

// GET /api/v1/custom-domain — everything the settings page needs
router.get('/', ...viewer, async (req, res) => {
    try { res.json(await statusPayload(req.tenant)); }
    catch (err) { send(res, err, 'Could not load custom domain settings.'); }
});

// POST /api/v1/custom-domain/check — validate an address before paying or connecting
router.post('/check', enabledOnly, ...owner, async (req, res) => {
    try { res.json({ ok: true, ...(await domains.checkHostname(req.tenant, req.body?.hostname)) }); }
    catch (err) { send(res, err, 'Could not check that address.'); }
});

// POST /api/v1/custom-domain/checkout — start or resume the PayPal subscription for the add-on
router.post('/checkout', enabledOnly, paymentLimiter, ...owner, async (req, res) => {
    try {
        if (req.body?.accept_terms !== true) return res.status(400).json({ error: 'Please confirm the monthly charge and terms first.' });
        let hostname = null;
        if (req.body?.hostname) hostname = (await domains.checkHostname(req.tenant, req.body.hostname)).hostname;
        const result = await billing.startCheckout({ tenant: req.tenant, user: req.user, hostname });
        res.json({ state: result.state, approveUrl: result.approveUrl || null, reused: Boolean(result.reused), addon: billing.publicAddon(result.addon) });
    } catch (err) { send(res, err, 'Could not start checkout.'); }
});

// POST /api/v1/custom-domain/checkout/confirm — after PayPal sends the owner back (verified with PayPal, not trusted)
router.post('/checkout/confirm', enabledOnly, paymentLimiter, ...owner, async (req, res) => {
    try {
        const addon = await billing.confirmCheckout({ tenant: req.tenant, user: req.user, reference: req.body?.reference, subscriptionId: req.body?.subscription_id || null });
        res.json({ addon: billing.publicAddon(addon), ...(await statusPayload(req.tenant)) });
    } catch (err) { send(res, err, 'Could not confirm the PayPal payment yet.'); }
});

// POST /api/v1/custom-domain/connect — claim the address and get the DNS records
router.post('/connect', enabledOnly, ...owner, async (req, res) => {
    try {
        const domain = await domains.connectDomain({ tenant: req.tenant, user: req.user, hostname: req.body?.hostname });
        res.status(domain.reused ? 200 : 201).json({ domain: domains.publicDomain(domain) });
    } catch (err) { send(res, err, 'Could not connect that address.'); }
});

// POST /api/v1/custom-domain/refresh — "Check again" (limited to once every 30 seconds)
router.post('/refresh', enabledOnly, ...owner, async (req, res) => {
    try {
        let domain = await domains.currentDomain(req.tenant.id);
        if (!domain) return res.status(404).json({ error: 'No custom domain is set up yet.' });
        const recent = domain.last_checked_at && Date.now() - new Date(domain.last_checked_at).getTime() < 30 * 1000;
        if (!recent) domain = await domains.refreshDomain(domain.id, { source: 'tenant', actorUserId: req.user.id });
        res.json({ domain: domains.publicDomain(domain), throttled: Boolean(recent) });
    } catch (err) { send(res, err, 'Could not check the domain right now.'); }
});

// POST /api/v1/custom-domain/disconnect — stop using the address (billing is separate)
router.post('/disconnect', enabledOnly, ...owner, async (req, res) => {
    try {
        if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the disconnection.' });
        const domain = await domains.disconnectDomain({ tenantId: req.tenant.id, actor: req.user, reason: 'Disconnected by the business' });
        if (!domain) return res.status(404).json({ error: 'No custom domain is set up.' });
        res.json({ ok: true, ...(await statusPayload(req.tenant)) });
    } catch (err) { send(res, err, 'Could not disconnect the domain.'); }
});

// POST /api/v1/custom-domain/cancel — cancel future add-on payments at PayPal (base plan untouched)
router.post('/cancel', enabledOnly, paymentLimiter, ...owner, async (req, res) => {
    try {
        if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the cancellation.' });
        const addon = await billing.cancelAddon({ tenant: req.tenant, user: req.user, reason: String(req.body?.reason || '').slice(0, 300) || null });
        res.json({ addon: billing.publicAddon(addon), ...(await statusPayload(req.tenant)) });
    } catch (err) { send(res, err, 'Could not cancel the add-on.'); }
});

// POST /api/v1/custom-domain/support — ask ICSS for help with the setup
router.post('/support', enabledOnly, paymentLimiter, ...owner, async (req, res) => {
    try {
        const message = String(req.body?.message || '').trim().slice(0, 2000);
        if (message.length < 5) return res.status(400).json({ error: 'Tell us briefly what you need help with.' });
        const domain = await domains.currentDomain(req.tenant.id);
        const context = domain ? `\n\nDomain: ${domain.display_hostname} (${domain.status})${domain.last_error ? `\nLast error: ${domain.last_error}` : ''}` : '';
        await require('../../services/email').sendSupportRequestEmail({
            tenant: req.tenant, user: req.user, category: 'custom_domain', subject: 'Custom domain help', message: message + context, pageUrl: '/admin/custom-domain.html',
        });
        res.json({ ok: true });
    } catch (err) { send(res, err, 'Could not send your message. Email us instead.'); }
});

module.exports = router;
