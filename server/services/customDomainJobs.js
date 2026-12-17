/**
 * Periodic Custom Domain maintenance (pg-boss queue "custom-domain-maintenance", every 15 minutes).
 *
 * 1. Reconcile add-ons with PayPal in small batches (catches missed or out-of-order webhooks).
 * 2. End complimentary access that ran out and abandon checkouts nobody approved.
 * 3. Apply the base-subscription policy: when the ICSS subscription has ended, stop charging for the add-on.
 * 4. Re-check due domains (DNS + certificate) and release long-disabled ones.
 */
const db = require('../db/connection');
const billing = require('./customDomainBilling');
const domains = require('./customDomainService');
const { logAudit } = require('./audit');
const { getCustomDomainConfig } = require('./customDomainConfig');

const QUEUE = 'custom-domain-maintenance';
const DAY_MS = 24 * 60 * 60 * 1000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function reconcileAddons({ limit = 20, pauseMs = 250 } = {}) {
    const { rows } = await db.query(
        `SELECT id FROM tenant_addons
         WHERE provider='paypal' AND external_subscription_id IS NOT NULL
           AND (status IN ('pending_approval','pending_payment','active','past_due')
                OR (status='cancelled' AND paid_through > NOW() - interval '2 days'))
           AND (last_reconciled_at IS NULL OR last_reconciled_at < NOW() - CASE WHEN status IN ('pending_approval','pending_payment','past_due') THEN interval '30 minutes' ELSE interval '6 hours' END)
         ORDER BY last_reconciled_at NULLS FIRST LIMIT $1`, [limit]);
    let done = 0;
    for (const row of rows) {
        try { await billing.reconcileAddon(row.id, { source: 'reconcile' }); done += 1; }
        catch (err) { console.error('[CustomDomain/Reconcile]', row.id, err.message); }
        await sleep(pauseMs);
    }
    return done;
}

async function expireStaleState() {
    const comps = await db.query(
        `UPDATE tenant_addons SET status='expired', updated_at=NOW() WHERE status='complimentary' AND comp_until < NOW() RETURNING id, tenant_id`);
    const abandoned = await db.query(
        `UPDATE tenant_addons SET status='abandoned', updated_at=NOW()
         WHERE status='pending_approval' AND external_subscription_id IS NULL AND checkout_expires_at < NOW() - interval '1 hour' RETURNING id`);
    if (comps.rows.length) domains.invalidateDomainCache();
    return { complimentaryEnded: comps.rows.length, abandoned: abandoned.rows.length };
}

/**
 * Proposed policy (owner sign-off pending; switch off with CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END=false):
 * routing stops as soon as base access ends; PayPal renewals of the add-on are cancelled when the base
 * subscription is cancelled, or after the grace period if it stays expired. The business is told each time.
 */
async function applyBasePolicy() {
    const config = getCustomDomainConfig();
    const { rows } = await db.query(
        `SELECT a.*, t.active AS tenant_active, t.subscription_status
         FROM tenant_addons a JOIN tenants t ON t.id = a.tenant_id
         WHERE a.status IN ('active','past_due','pending_payment')`);
    let cancelled = 0;
    for (const addon of rows) {
        const baseActive = billing.baseAccessActive({ active: addon.tenant_active, subscription_status: addon.subscription_status });
        if (baseActive) {
            if (addon.base_inactive_since) await db.query(`UPDATE tenant_addons SET base_inactive_since=NULL, updated_at=NOW() WHERE id=$1`, [addon.id]);
            continue;
        }
        if (!addon.base_inactive_since) {
            await db.query(`UPDATE tenant_addons SET base_inactive_since=NOW(), updated_at=NOW() WHERE id=$1`, [addon.id]);
            domains.invalidateDomainCache();
            await billing.notifyTenant(addon.tenant_id, 'Custom domain paused',
                'Your ICSS Bookings subscription is not active, so your custom domain is paused. The custom domain add-on is billed separately by PayPal. Renew your subscription to bring it back, or cancel the add-on in custom domain settings.');
            continue;
        }
        const baseCancelled = ['canceled', 'cancelled'].includes(String(addon.subscription_status || '').toLowerCase()) || addon.tenant_active === false;
        const overdue = Date.now() - new Date(addon.base_inactive_since).getTime() > config.graceDays * DAY_MS;
        if (!config.autoCancelWhenBaseEnds || !(baseCancelled || overdue) || !addon.external_subscription_id) continue;
        try {
            await billing.cancelAddon({ tenant: { id: addon.tenant_id }, user: null, reason: 'ICSS Bookings subscription ended', source: 'system' });
            await logAudit({ tenantId: addon.tenant_id, action: 'custom_domain.auto_cancelled_base_ended', entity: 'tenant_addon', entityId: addon.id, metadata: { subscriptionStatus: addon.subscription_status } });
            await billing.notifyTenant(addon.tenant_id, 'Custom domain add-on cancelled',
                'Because your ICSS Bookings subscription has ended, we cancelled the custom domain add-on so PayPal stops charging for it.');
            cancelled += 1;
        } catch (err) {
            await db.query(`UPDATE tenant_addons SET needs_review=true, review_reason=$2, updated_at=NOW() WHERE id=$1`, [addon.id, `Automatic cancellation failed: ${String(err.message).slice(0, 200)}`]);
            console.error('[CustomDomain/BasePolicy]', addon.id, err.message);
        }
    }
    return cancelled;
}

async function runCustomDomainMaintenance() {
    const config = getCustomDomainConfig();
    if (!config.enabled) return { skipped: true };
    const result = { ...(await expireStaleState()) };
    result.reconciled = await reconcileAddons();
    result.baseCancelled = await applyBasePolicy();
    result.domainsChecked = await domains.runDueDomainChecks();
    result.released = await domains.releaseLongDisabled();
    return result;
}

async function registerCustomDomainJobs(boss) {
    if (!getCustomDomainConfig().enabled) return false;
    await boss.createQueue(QUEUE);
    await boss.work(QUEUE, async () => {
        const result = await runCustomDomainMaintenance();
        if (Object.values(result).some(value => value)) console.log('[CustomDomain/Maintenance]', JSON.stringify(result));
    });
    await boss.schedule(QUEUE, '*/15 * * * *', {}, { singletonKey: QUEUE, retryLimit: 1 });
    return true;
}

module.exports = { QUEUE, reconcileAddons, expireStaleState, applyBasePolicy, runCustomDomainMaintenance, registerCustomDomainJobs };
