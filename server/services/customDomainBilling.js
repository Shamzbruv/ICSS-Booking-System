/**
 * Custom Domain add-on billing (PayPal Subscriptions).
 *
 * Rules this module enforces:
 * - The plan and price are chosen on the server from customDomainConfig; the browser never sends them.
 * - A business has at most one open add-on (database partial unique index); pending checkouts are reused.
 * - Approval is not payment. The add-on becomes "active" only after PayPal shows a COMPLETED
 *   transaction for the configured amount and currency.
 * - State is always derived from PayPal's current view of the subscription (API read), so
 *   duplicate or out-of-order webhooks cannot resurrect a cancelled or expired add-on.
 * - The base ICSS subscription is never read from or written to here.
 */
const crypto = require('node:crypto');
const db = require('../db/connection');
const paypal = require('./paypalApi');
const { logAudit } = require('./audit');
const { getCustomDomainConfig, checkoutConfigProblems } = require('./customDomainConfig');

const OPEN_STATUSES = ['pending_approval', 'pending_payment', 'active', 'past_due', 'complimentary'];
const REFERENCE_PREFIX = 'cdom:';
const ACTIVE_SLACK_MS = 3 * 24 * 60 * 60 * 1000; // renewals can land a little after the billing date
const DAY_MS = 24 * 60 * 60 * 1000;

function httpError(status, message, extra = {}) {
    return Object.assign(new Error(message), { status, ...extra });
}

function money(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number * 100) / 100 : null;
}

// ── Entitlement ──────────────────────────────────────────────────────────────

/** Base ICSS access, as the rest of the platform already defines it. */
function baseAccessActive(tenant) {
    if (!tenant || tenant.active === false) return false;
    return !['expired', 'canceled', 'cancelled', 'suspended'].includes(String(tenant.subscription_status || '').toLowerCase());
}

/** Whether a paid (or owner-granted) add-on currently covers custom routing. */
function addonCovers(addon, now = new Date()) {
    if (!addon) return { covered: false, reason: 'no_addon' };
    const time = value => (value ? new Date(value).getTime() : null);
    const at = now.getTime();
    switch (addon.status) {
    case 'active': {
        const paidThrough = time(addon.paid_through);
        return paidThrough === null || paidThrough + ACTIVE_SLACK_MS > at
            ? { covered: true, reason: 'paid' } : { covered: false, reason: 'renewal_overdue' };
    }
    case 'past_due':
        return time(addon.grace_until) > at ? { covered: true, reason: 'grace' } : { covered: false, reason: 'payment_failed' };
    case 'cancelled':
        return time(addon.paid_through) > at ? { covered: true, reason: 'cancelled_paid_through' } : { covered: false, reason: 'cancelled' };
    case 'complimentary':
        return time(addon.comp_until) > at ? { covered: true, reason: 'complimentary' } : { covered: false, reason: 'complimentary_ended' };
    default:
        return { covered: false, reason: addon.status };
    }
}

function entitlementFor(tenant, addon, now = new Date()) {
    if (!baseAccessActive(tenant)) return { entitled: false, reason: 'base_inactive' };
    if (tenant.custom_domain_included === true && tenant.paypal_subscription_id && ["paid", "trial"].includes(String(tenant.subscription_status).toLowerCase())) return { entitled: true, reason: "professional_subscription" };
    const cover = addonCovers(addon, now);
    return { entitled: cover.covered, reason: cover.reason };
}

/** The add-on row that decides access: an open one if any, otherwise the most recent with paid time left. */
async function currentAddon(tenantId, client = db) {
    const { rows } = await client.query(
        `SELECT * FROM tenant_addons WHERE tenant_id=$1 AND addon_key='custom_domain' AND status<>'abandoned'
         ORDER BY (status = ANY($2::text[])) DESC, COALESCE(paid_through, comp_until, created_at) DESC, created_at DESC LIMIT 1`,
        [tenantId, OPEN_STATUSES]);
    return rows[0] || null;
}

async function tenantEntitlement(tenantId, client = db) {
    const { rows } = await client.query('SELECT id, slug, name, active, subscription_status, custom_domain_included, paypal_subscription_id FROM tenants WHERE id=$1', [tenantId]);
    if (!rows[0]) return { entitled: false, reason: 'no_tenant', addon: null, tenant: null };
    const addon = await currentAddon(tenantId, client);
    return { ...entitlementFor(rows[0], addon), addon, tenant: rows[0] };
}

// ── PayPal plan check ────────────────────────────────────────────────────────

let planCache = { planId: null, checkedAt: 0, problem: null };

/** Refuse checkout unless PayPal's live plan is active, monthly, USD and exactly the configured price, with no trial. */
async function assertPlanMatchesConfig(config = getCustomDomainConfig(), { fresh = false } = {}) {
    if (!fresh && planCache.planId === config.planId && Date.now() - planCache.checkedAt < 10 * 60 * 1000) {
        if (planCache.problem) throw httpError(503, planCache.problem);
        return true;
    }
    let problem = null;
    try {
        const plan = await paypal.getPlan(config.planId);
        const cycles = Array.isArray(plan.billing_cycles) ? plan.billing_cycles : [];
        const regular = cycles.find(cycle => cycle.tenure_type === 'REGULAR');
        const price = regular?.pricing_scheme?.fixed_price;
        if (plan.status !== 'ACTIVE') problem = `The PayPal custom domain plan is ${plan.status || 'not active'}.`;
        else if (cycles.some(cycle => cycle.tenure_type === 'TRIAL')) problem = 'The PayPal custom domain plan has a trial period; the add-on must not include one.';
        else if (!regular || regular.frequency?.interval_unit !== 'MONTH' || Number(regular.frequency?.interval_count) !== 1) problem = 'The PayPal custom domain plan must bill once a month.';
        else if (price?.currency_code !== config.currency) problem = `The PayPal custom domain plan charges ${price?.currency_code || 'an unknown currency'}, expected ${config.currency}.`;
        else if (money(price.value) !== money(config.priceUsd)) problem = `The PayPal custom domain plan charges ${price.value}, expected ${money(config.priceUsd).toFixed(2)}.`;
        else if (Number(plan.payment_preferences?.setup_fee?.value || 0) > 0) problem = 'The PayPal custom domain plan has a setup fee; the add-on must not include one.';
    } catch (err) {
        if (err.status === 400) problem = 'PAYPAL_CUSTOM_DOMAIN_PLAN_ID is not a valid PayPal plan ID.';
        else throw httpError(503, 'PayPal is not reachable right now. Please try again shortly.');
    }
    planCache = { planId: config.planId, checkedAt: Date.now(), problem };
    if (problem) {
        console.error('[CustomDomain/Plan]', problem);
        throw httpError(503, problem);
    }
    return true;
}

// ── History ──────────────────────────────────────────────────────────────────

async function recordAddonEvent(client, addon, { source, eventType, providerEventId = null, transactionId = null, amount = null, currency = null, fromStatus = null, toStatus = null, detail = {}, actorUserId = null }) {
    const result = await client.query(
        `INSERT INTO tenant_addon_events (addon_id, tenant_id, source, event_type, provider_event_id, transaction_id, amount, currency, from_status, to_status, detail, actor_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
        [addon.id, addon.tenant_id, source, eventType, providerEventId, transactionId, amount, currency, fromStatus, toStatus, JSON.stringify(detail || {}), actorUserId]);
    return result.rows.length > 0;
}

// ── Checkout ─────────────────────────────────────────────────────────────────

function returnUrls(config, reference) {
    const page = `${config.platformOrigin}/admin/custom-domain.html`;
    return {
        returnUrl: `${page}?paypal=return&ref=${encodeURIComponent(reference)}`,
        cancelUrl: `${page}?paypal=cancel&ref=${encodeURIComponent(reference)}`,
    };
}

function approveLink(subscription) {
    const link = (subscription?.links || []).find(item => item.rel === 'approve' || item.rel === 'payer-action');
    if (!link?.href) return null;
    try {
        const url = new URL(link.href);
        return url.protocol === 'https:' && /(^|\.)paypal\.com$/i.test(url.hostname) ? url.toString() : null;
    } catch { return null; }
}

/**
 * Start (or resume) PayPal checkout for the add-on.
 * Returns { state: 'approve', approveUrl } | { state: 'already_active' | 'pending_payment', addon }.
 */
async function startCheckout({ tenant, user, hostname = null }) {
    if (tenant.custom_domain_included === true) throw httpError(409, "Your Professional subscription already includes one custom domain.");
    const config = getCustomDomainConfig();
    const problems = checkoutConfigProblems(config);
    if (problems.length) throw httpError(503, 'Custom domain checkout is not available right now.', { problems });
    if (!baseAccessActive(tenant)) throw httpError(402, 'Your ICSS Bookings subscription needs to be active before adding a custom domain.');
    await assertPlanMatchesConfig(config);

    const plan = await db.transaction(async client => {
        const locked = await client.query('SELECT custom_domain_included FROM tenants WHERE id=$1 FOR UPDATE', [tenant.id]);
        if (locked.rows[0]?.custom_domain_included === true) throw httpError(409, 'Your Professional subscription already includes one custom domain.');
        const { rows } = await client.query(
            `SELECT * FROM tenant_addons WHERE tenant_id=$1 AND addon_key='custom_domain' AND status = ANY($2::text[]) FOR UPDATE`,
            [tenant.id, OPEN_STATUSES]);
        const open = rows[0];
        if (open) {
            if (['active', 'past_due', 'complimentary'].includes(open.status)) return { state: 'already_active', addon: open };
            if (open.status === 'pending_payment') return { state: 'pending_payment', addon: open };
            const fresh = open.checkout_expires_at && new Date(open.checkout_expires_at) > new Date();
            if (fresh && open.approve_url) return { state: 'approve', addon: open, approveUrl: open.approve_url, reused: true };
            if (fresh) throw httpError(409, 'A checkout is already being prepared. Please wait a moment and try again.');
            await client.query(`UPDATE tenant_addons SET status='abandoned', updated_at=NOW() WHERE id=$1`, [open.id]);
            await recordAddonEvent(client, open, { source: 'tenant', eventType: 'checkout_expired', fromStatus: open.status, toStatus: 'abandoned', actorUserId: user?.id || null });
        }
        const reference = crypto.randomBytes(24).toString('base64url');
        const inserted = await client.query(
            `INSERT INTO tenant_addons (tenant_id, addon_key, provider, plan_id, currency, amount, checkout_reference, checkout_expires_at, requested_hostname, status, created_by)
             VALUES ($1,'custom_domain','paypal',$2,$3,$4,$5,NOW() + ($6 || ' hours')::interval,$7,'pending_approval',$8) RETURNING *`,
            [tenant.id, config.planId, config.currency, money(config.priceUsd), reference, String(config.pendingCheckoutHours), hostname, user?.id || null]);
        await recordAddonEvent(client, inserted.rows[0], { source: 'tenant', eventType: 'checkout_started', toStatus: 'pending_approval', amount: money(config.priceUsd), currency: config.currency, actorUserId: user?.id || null, detail: { planId: config.planId } });
        return { state: 'create', addon: inserted.rows[0] };
    });
    if (plan.state !== 'create') return plan;

    const addon = plan.addon;
    const { returnUrl, cancelUrl } = returnUrls(config, addon.checkout_reference);
    let subscription;
    try {
        subscription = await paypal.createSubscription({
            planId: addon.plan_id, customId: REFERENCE_PREFIX + addon.checkout_reference,
            returnUrl, cancelUrl, brandName: 'ICSS Bookings', requestId: `cdom-${addon.id}`,
        });
    } catch (err) {
        await db.query(`UPDATE tenant_addons SET status='abandoned', reconcile_error=$2, updated_at=NOW() WHERE id=$1`, [addon.id, String(err.message).slice(0, 300)]);
        throw httpError(err.status || 503, 'PayPal could not start the checkout. Nothing was charged. Please try again.');
    }
    const approveUrl = approveLink(subscription);
    const valid = subscription?.id && subscription.plan_id === addon.plan_id
        && (!subscription.custom_id || subscription.custom_id === REFERENCE_PREFIX + addon.checkout_reference) && approveUrl;
    if (!valid) {
        await db.query(`UPDATE tenant_addons SET status='abandoned', needs_review=true, review_reason='PayPal returned an unexpected checkout', updated_at=NOW() WHERE id=$1`, [addon.id]);
        throw httpError(502, 'PayPal returned an unexpected checkout. Nothing was charged.');
    }
    await db.query(
        `UPDATE tenant_addons SET external_subscription_id=$2, approve_url=$3, provider_status=$4, updated_at=NOW() WHERE id=$1`,
        [addon.id, subscription.id, approveUrl, subscription.status || null]);
    await logAudit({ tenantId: tenant.id, userId: user?.id || null, action: 'custom_domain.checkout_started', entity: 'tenant_addon', entityId: addon.id, metadata: { subscriptionId: subscription.id } });
    return { state: 'approve', addon: { ...addon, external_subscription_id: subscription.id }, approveUrl };
}

// ── Deriving state from PayPal ───────────────────────────────────────────────

function transactionMoney(txn) {
    const gross = txn?.amount_with_breakdown?.gross_amount || txn?.amount;
    return { value: money(gross?.value), currency: gross?.currency_code || null };
}

/**
 * Pure: given what we stored and what PayPal reports now, decide the add-on state.
 * `transactions` is PayPal's transaction list for the subscription (newest first or any order).
 */
function deriveAddonState(addon, subscription, transactions, config, now = new Date()) {
    const expected = { value: money(addon.amount ?? config.priceUsd), currency: addon.currency || config.currency };
    const sorted = [...(transactions || [])].sort((a, b) => new Date(b.time) - new Date(a.time));
    const completed = sorted.filter(txn => txn.status === 'COMPLETED');
    const matching = completed.filter(txn => {
        const m = transactionMoney(txn);
        return m.value === expected.value && m.currency === expected.currency;
    });
    const mismatched = completed.filter(txn => !matching.includes(txn));
    const latest = sorted[0] || null;
    const lastPaid = matching[0] || null;
    const billing = subscription?.billing_info || {};
    const nextBilling = billing.next_billing_time ? new Date(billing.next_billing_time) : null;
    const failedCount = Number(billing.failed_payments_count || 0);
    const outstanding = Number(billing.outstanding_balance?.value || 0);
    const reviews = [];
    if (mismatched.length) reviews.push(`PayPal recorded a payment with an unexpected amount or currency (${mismatched.map(t => `${transactionMoney(t).value} ${transactionMoney(t).currency}`).join(', ')}).`);

    let status;
    switch (subscription?.status) {
    case 'APPROVAL_PENDING':
        status = addon.checkout_expires_at && new Date(addon.checkout_expires_at) < now ? 'abandoned' : 'pending_approval';
        break;
    case 'APPROVED':
        status = 'pending_payment';
        break;
    case 'ACTIVE':
        if (latest && ['REFUNDED', 'PARTIALLY_REFUNDED', 'REVERSED'].includes(latest.status)) { status = 'refunded'; reviews.push('The latest add-on payment was refunded or reversed.'); }
        else if (!lastPaid) status = 'pending_payment';
        else if (failedCount > 0 || outstanding > 0) status = 'past_due';
        else status = 'active';
        break;
    case 'SUSPENDED':
        status = lastPaid ? 'past_due' : 'pending_payment';
        break;
    case 'CANCELLED':
        status = lastPaid ? 'cancelled' : 'abandoned';
        break;
    case 'EXPIRED':
        status = 'expired';
        break;
    default:
        status = addon.status;
        reviews.push(`PayPal reported an unknown subscription status (${subscription?.status || 'none'}).`);
    }
    if (status === 'active' && mismatched.length && !lastPaid) status = 'pending_payment';

    // Paid-through: the next billing date while active, otherwise one month after the last good payment.
    let paidThrough = addon.paid_through ? new Date(addon.paid_through) : null;
    if (lastPaid) {
        const fromPayment = new Date(new Date(lastPaid.time).getTime() + 31 * DAY_MS);
        const candidate = status === 'active' && nextBilling && nextBilling > new Date(lastPaid.time) ? nextBilling : fromPayment;
        if (!paidThrough || candidate > paidThrough || ['active'].includes(status)) paidThrough = candidate;
    }
    if (status === 'refunded') paidThrough = now;

    let graceUntil = addon.grace_until ? new Date(addon.grace_until) : null;
    if (status === 'past_due') {
        if (!graceUntil || addon.status !== 'past_due') graceUntil = new Date(now.getTime() + config.graceDays * DAY_MS);
    } else graceUntil = null;

    // A cancelled/expired/refunded add-on coming back to life is unusual: allow it (PayPal is the
    // source of truth after a fresh API read) but flag it for the platform owner.
    if (['cancelled', 'expired', 'refunded'].includes(addon.status) && ['active', 'past_due'].includes(status)) {
        reviews.push(`Add-on moved from ${addon.status} back to ${status} according to PayPal.`);
    }

    return {
        status, providerStatus: subscription?.status || null,
        paidThrough, graceUntil, nextBillingAt: ['active', 'past_due'].includes(status) ? nextBilling : null,
        lastPayment: lastPaid ? { at: new Date(lastPaid.time), id: lastPaid.id, ...transactionMoney(lastPaid) } : null,
        payments: sorted.map(txn => ({ id: txn.id, status: txn.status, time: txn.time, ...transactionMoney(txn) })),
        review: reviews.length ? reviews.join(' ') : null,
    };
}

function identityProblem(addon, subscription, config) {
    if (!subscription) return 'PayPal did not return the subscription.';
    if (subscription.id !== addon.external_subscription_id) return 'PayPal subscription ID does not match.';
    if (subscription.plan_id !== addon.plan_id) return 'PayPal subscription is on a different plan.';
    if (config.basePlanId && subscription.plan_id === config.basePlanId) return 'PayPal subscription is on the signup plan, not the add-on plan.';
    if (subscription.custom_id && subscription.custom_id !== REFERENCE_PREFIX + addon.checkout_reference) return 'PayPal subscription belongs to a different checkout.';
    const self = (subscription.links || []).find(link => link.rel === 'self')?.href;
    if (self && !self.startsWith(paypal.apiBase())) return 'PayPal subscription belongs to a different PayPal environment.';
    return null;
}

const NOTICES = {
    active: ['Custom domain add-on active', 'Your custom domain payment went through. You can now connect your domain.'],
    past_due: ['Custom domain payment failed', 'PayPal could not collect the custom domain payment. Update your PayPal payment method to keep your domain connected.'],
    cancelled: ['Custom domain add-on cancelled', 'Future custom domain payments are cancelled. Your domain stays connected until the end of the paid period.'],
    expired: ['Custom domain add-on ended', 'Your custom domain is no longer connected. Your ICSS Bookings link still works.'],
    refunded: ['Custom domain payment refunded', 'The custom domain payment was refunded, so the domain has been disconnected. Your ICSS Bookings link still works.'],
};

/**
 * Re-read PayPal and bring one add-on up to date. Safe to call any number of times.
 * Throws a retryable error when PayPal cannot be reached (webhook callers rely on that to retry).
 */
async function reconcileAddon(addonId, { source = 'reconcile', providerEventId = null, eventType = null, actorUserId = null } = {}) {
    const config = getCustomDomainConfig();
    const { rows } = await db.query('SELECT * FROM tenant_addons WHERE id=$1', [addonId]);
    const addon = rows[0];
    if (!addon) throw httpError(404, 'Add-on not found.');
    if (!addon.external_subscription_id) {
        if (addon.status === 'pending_approval' && addon.checkout_expires_at && new Date(addon.checkout_expires_at) < new Date()) {
            await db.query(`UPDATE tenant_addons SET status='abandoned', last_reconciled_at=NOW(), updated_at=NOW() WHERE id=$1`, [addon.id]);
        }
        return { addon, changed: false };
    }

    let subscription;
    try { subscription = await paypal.getSubscription(addon.external_subscription_id); }
    catch (err) {
        if (err.status === 404 && addon.status === 'pending_approval') {
            await db.query(`UPDATE tenant_addons SET status='abandoned', last_reconciled_at=NOW(), updated_at=NOW() WHERE id=$1`, [addon.id]);
            return { addon: { ...addon, status: 'abandoned' }, changed: true };
        }
        await db.query(`UPDATE tenant_addons SET reconcile_error=$2, updated_at=NOW() WHERE id=$1`, [addon.id, String(err.message).slice(0, 300)]);
        throw Object.assign(err, { retryable: err.retryable !== false });
    }
    const problem = identityProblem(addon, subscription, config);
    if (problem) {
        await db.query(`UPDATE tenant_addons SET needs_review=true, review_reason=$2, reconcile_error=$2, last_reconciled_at=NOW(), updated_at=NOW() WHERE id=$1`, [addon.id, problem]);
        await logAudit({ tenantId: addon.tenant_id, action: 'custom_domain.reconcile_mismatch', entity: 'tenant_addon', entityId: addon.id, metadata: { problem } });
        return { addon, changed: false, problem };
    }

    let transactions = [];
    if (!['APPROVAL_PENDING'].includes(subscription.status)) {
        const since = new Date(new Date(addon.created_at).getTime() - DAY_MS);
        transactions = await paypal.listSubscriptionTransactions(addon.external_subscription_id, since);
    }
    const next = deriveAddonState(addon, subscription, transactions, config);

    const result = await db.transaction(async client => {
        const locked = (await client.query('SELECT * FROM tenant_addons WHERE id=$1 FOR UPDATE', [addon.id])).rows[0];
        if (providerEventId) {
            const fresh = await recordAddonEvent(client, locked, { source, eventType: eventType || 'webhook', providerEventId, fromStatus: locked.status, toStatus: next.status, detail: { providerStatus: next.providerStatus } });
            if (!fresh) return { addon: locked, changed: false, duplicate: true };
        }
        for (const payment of next.payments) {
            const kind = payment.status === 'COMPLETED' ? 'payment_completed' : `payment_${String(payment.status || 'unknown').toLowerCase()}`;
            await recordAddonEvent(client, locked, { source, eventType: kind, transactionId: payment.id, amount: payment.value, currency: payment.currency, detail: { time: payment.time } });
        }
        const updated = (await client.query(
            `UPDATE tenant_addons SET status=$2, provider_status=$3, paid_through=$4, grace_until=$5, next_billing_at=$6,
                last_payment_at=COALESCE($7, last_payment_at), last_payment_amount=COALESCE($8, last_payment_amount),
                last_payment_currency=COALESCE($9, last_payment_currency), last_transaction_id=COALESCE($10, last_transaction_id),
                cancelled_at=CASE WHEN $2 IN ('cancelled','expired') THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
                needs_review = needs_review OR $11::text IS NOT NULL, review_reason=COALESCE($11, review_reason),
                reconcile_error=NULL, last_reconciled_at=NOW(), updated_at=NOW()
             WHERE id=$1 RETURNING *`,
            [locked.id, next.status, next.providerStatus, next.paidThrough, next.graceUntil, next.nextBillingAt,
                next.lastPayment?.at || null, next.lastPayment?.value ?? null, next.lastPayment?.currency || null, next.lastPayment?.id || null, next.review])).rows[0];
        if (locked.status !== updated.status) {
            await recordAddonEvent(client, locked, { source, eventType: 'status_changed', fromStatus: locked.status, toStatus: updated.status, actorUserId, detail: { providerStatus: next.providerStatus } });
        }
        return { addon: updated, changed: locked.status !== updated.status, previous: locked.status };
    });

    if (result.changed) {
        require('./customDomainService').invalidateDomainCache();
        await logAudit({ tenantId: addon.tenant_id, userId: actorUserId, action: `custom_domain.addon_${result.addon.status}`, entity: 'tenant_addon', entityId: addon.id, metadata: { from: result.previous, providerStatus: next.providerStatus, source } });
        const notice = NOTICES[result.addon.status];
        if (notice) await notifyTenant(addon.tenant_id, notice[0], notice[1]);
        if (result.addon.status === 'active') await require('./customDomainService').resumeDomainsForTenant(addon.tenant_id).catch(err => console.error('[CustomDomain/Resume]', err.message));
    }
    return result;
}

async function notifyTenant(tenantId, title, body) {
    const url = '/admin/custom-domain.html';
    require('./notifications').notifySafe(tenantId, { type: 'billing', title, body, url, tag: 'custom-domain' });
    try {
        const { rows } = await db.query(`SELECT email FROM users WHERE tenant_id=$1 AND role='tenant_admin' AND COALESCE(active,true)=true`, [tenantId]);
        const config = getCustomDomainConfig();
        await require('./email').sendCustomDomainEmail({
            to: rows.map(row => row.email), subject: title, heading: title, paragraphs: [body],
            action: { label: 'Open custom domain settings', url: `${config.platformOrigin}${url}` },
        });
    } catch (err) { console.error('[CustomDomain/Email]', err.message); }
}

// ── Return from PayPal ───────────────────────────────────────────────────────

async function confirmCheckout({ tenant, user, reference, subscriptionId }) {
    if (!reference || typeof reference !== 'string' || reference.length > 100) throw httpError(400, 'Missing checkout reference.');
    const { rows } = await db.query(`SELECT * FROM tenant_addons WHERE checkout_reference=$1 AND tenant_id=$2`, [reference, tenant.id]);
    const addon = rows[0];
    if (!addon) throw httpError(404, 'This checkout was not found for your business.');
    if (subscriptionId && addon.external_subscription_id && subscriptionId !== addon.external_subscription_id) {
        throw httpError(409, 'This PayPal subscription does not belong to this checkout.');
    }
    const result = await reconcileAddon(addon.id, { source: 'return', actorUserId: user?.id || null });
    return result.addon;
}

// ── Cancellation ─────────────────────────────────────────────────────────────

async function cancelAddon({ tenant, user, reason, source = 'tenant' }) {
    const addon = await currentAddon(tenant.id);
    if (!addon || !OPEN_STATUSES.includes(addon.status)) throw httpError(404, 'There is no custom domain add-on to cancel.');
    if (addon.status === 'complimentary') throw httpError(409, 'This add-on was granted by ICSS. Contact support to change it.');
    if (!addon.external_subscription_id || addon.status === 'pending_approval') {
        await db.query(`UPDATE tenant_addons SET status='abandoned', cancel_reason=$2, updated_at=NOW() WHERE id=$1`, [addon.id, reason || null]);
        await db.transaction(client => recordAddonEvent(client, addon, { source, eventType: 'checkout_cancelled', fromStatus: addon.status, toStatus: 'abandoned', actorUserId: user?.id || null }));
        return { ...addon, status: 'abandoned' };
    }
    const accepted = await paypal.cancelSubscription(addon.external_subscription_id, reason);
    if (!accepted) throw httpError(502, 'PayPal did not confirm the cancellation. Nothing changed; please try again.');
    await db.query(`UPDATE tenant_addons SET cancel_reason=$2, updated_at=NOW() WHERE id=$1`, [addon.id, String(reason || '').slice(0, 500) || null]);
    await db.transaction(client => recordAddonEvent(client, addon, { source, eventType: 'cancel_confirmed_by_paypal', fromStatus: addon.status, actorUserId: user?.id || null, detail: { reason: reason || null } }));
    await logAudit({ tenantId: tenant.id, userId: user?.id || null, action: 'custom_domain.cancel_requested', entity: 'tenant_addon', entityId: addon.id, metadata: { reason: reason || null, source } });
    const result = await reconcileAddon(addon.id, { source, actorUserId: user?.id || null });
    return result.addon;
}

// ── Webhooks ─────────────────────────────────────────────────────────────────

const ADDON_EVENTS = new Set([
    'BILLING.SUBSCRIPTION.CREATED', 'BILLING.SUBSCRIPTION.ACTIVATED', 'BILLING.SUBSCRIPTION.UPDATED',
    'BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED', 'BILLING.SUBSCRIPTION.EXPIRED',
    'BILLING.SUBSCRIPTION.RE-ACTIVATED', 'BILLING.SUBSCRIPTION.PAYMENT.FAILED',
    'PAYMENT.SALE.COMPLETED', 'PAYMENT.SALE.REFUNDED', 'PAYMENT.SALE.REVERSED', 'PAYMENT.SALE.DENIED', 'PAYMENT.SALE.PENDING',
]);

function subscriptionIdFromEvent(event) {
    const resource = event?.resource || {};
    if (String(event?.event_type || '').startsWith('PAYMENT.SALE.')) return resource.billing_agreement_id || null;
    return resource.id || null;
}

/**
 * Find the add-on a verified PayPal event belongs to. Returns null when it is not an add-on event,
 * so the caller can continue with the base-subscription and signup handling.
 */
async function findAddonForEvent(event) {
    const resource = event?.resource || {};
    const customId = typeof resource.custom_id === 'string' ? resource.custom_id : '';
    const subscriptionId = subscriptionIdFromEvent(event);
    if (subscriptionId) {
        const { rows } = await db.query(`SELECT * FROM tenant_addons WHERE provider='paypal' AND external_subscription_id=$1`, [subscriptionId]);
        if (rows[0]) return rows[0];
    }
    if (customId.startsWith(REFERENCE_PREFIX)) {
        const { rows } = await db.query(`SELECT * FROM tenant_addons WHERE checkout_reference=$1`, [customId.slice(REFERENCE_PREFIX.length)]);
        return rows[0] || { orphan: true, reference: customId };
    }
    const saleId = resource.sale_id || resource.id;
    if (String(event?.event_type || '').startsWith('PAYMENT.SALE.') && saleId) {
        const { rows } = await db.query(
            `SELECT a.* FROM tenant_addon_events e JOIN tenant_addons a ON a.id=e.addon_id WHERE e.transaction_id=$1 LIMIT 1`, [saleId]);
        if (rows[0]) return rows[0];
    }
    return null;
}

/** Returns true when the event was an add-on event (handled here and must NOT reach signup provisioning). */
async function handleAddonWebhook(event) {
    const addon = await findAddonForEvent(event);
    if (!addon) return false;
    if (addon.orphan) {
        // Carries our add-on marker but no row exists: never let it fall into signup provisioning.
        console.error(`[CustomDomain/Webhook] Event ${event.id} references unknown add-on checkout.`);
        await logAudit({ tenantId: null, action: 'custom_domain.orphan_webhook', entity: 'paypal_event', metadata: { eventId: event.id, eventType: event.event_type } });
        return true;
    }
    if (!ADDON_EVENTS.has(event.event_type)) {
        await db.transaction(client => recordAddonEvent(client, addon, { source: 'webhook', eventType: event.event_type, providerEventId: event.id }));
        return true;
    }
    await reconcileAddon(addon.id, { source: 'webhook', providerEventId: event.id, eventType: event.event_type });
    return true;
}

// ── Platform-owner overrides ─────────────────────────────────────────────────

async function grantComplimentary({ tenantId, days, reason, actor }) {
    const span = Math.round(Number(days));
    if (!(span >= 1 && span <= 90)) throw httpError(400, 'Complimentary access must be between 1 and 90 days.');
    if (!reason || String(reason).trim().length < 5) throw httpError(400, 'A written reason is required.');
    return db.transaction(async client => {
        await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [tenantId]);
        const { rows } = await client.query(`SELECT * FROM tenant_addons WHERE tenant_id=$1 AND addon_key='custom_domain' AND status = ANY($2::text[])`, [tenantId, OPEN_STATUSES]);
        if (rows[0] && rows[0].status !== 'complimentary') throw httpError(409, 'This business already has a paid or pending add-on. Use it instead of complimentary access.');
        let addon;
        if (rows[0]) {
            addon = (await client.query(`UPDATE tenant_addons SET comp_until=NOW() + ($2 || ' days')::interval, comp_reason=$3, comp_granted_by=$4, updated_at=NOW() WHERE id=$1 RETURNING *`, [rows[0].id, String(span), reason, actor.id])).rows[0];
        } else {
            addon = (await client.query(
                `INSERT INTO tenant_addons (tenant_id, addon_key, provider, checkout_reference, status, comp_until, comp_reason, comp_granted_by, created_by)
                 VALUES ($1,'custom_domain','owner_override',$2,'complimentary',NOW() + ($3 || ' days')::interval,$4,$5,$5) RETURNING *`,
                [tenantId, crypto.randomBytes(24).toString('base64url'), String(span), reason, actor.id])).rows[0];
        }
        await recordAddonEvent(client, addon, { source: 'platform', eventType: 'complimentary_granted', toStatus: 'complimentary', actorUserId: actor.id, detail: { days: span, reason } });
        return addon;
    });
}

async function endComplimentary({ tenantId, reason, actor }) {
    if (!reason || String(reason).trim().length < 5) throw httpError(400, 'A written reason is required.');
    const { rows } = await db.query(`UPDATE tenant_addons SET status='expired', comp_until=NOW(), updated_at=NOW() WHERE tenant_id=$1 AND status='complimentary' RETURNING *`, [tenantId]);
    if (!rows[0]) throw httpError(404, 'No complimentary access to end.');
    await db.transaction(client => recordAddonEvent(client, rows[0], { source: 'platform', eventType: 'complimentary_ended', fromStatus: 'complimentary', toStatus: 'expired', actorUserId: actor.id, detail: { reason } }));
    require('./customDomainService').invalidateDomainCache();
    return rows[0];
}

/** Platform status for one add-on, without checkout secrets (reference and approval link). */
function publicAddon(addon, { forOwner = false } = {}) {
    if (!addon) return null;
    const cover = addonCovers(addon);
    const view = {
        id: addon.id, status: addon.status, provider: addon.provider, providerStatus: addon.provider_status,
        amount: addon.amount !== null && addon.amount !== undefined ? Number(addon.amount) : null, currency: addon.currency,
        paidThrough: addon.paid_through, graceUntil: addon.grace_until, nextBillingAt: addon.next_billing_at,
        lastPaymentAt: addon.last_payment_at, lastPaymentAmount: addon.last_payment_amount !== null && addon.last_payment_amount !== undefined ? Number(addon.last_payment_amount) : null,
        lastPaymentCurrency: addon.last_payment_currency, cancelledAt: addon.cancelled_at, compUntil: addon.comp_until,
        coversRouting: cover.covered, coverReason: cover.reason, createdAt: addon.created_at,
    };
    if (forOwner) Object.assign(view, {
        tenantId: addon.tenant_id, planId: addon.plan_id, subscriptionId: addon.external_subscription_id,
        lastTransactionId: addon.last_transaction_id, needsReview: addon.needs_review, reviewReason: addon.review_reason,
        lastReconciledAt: addon.last_reconciled_at, reconcileError: addon.reconcile_error, compReason: addon.comp_reason,
    });
    return view;
}

module.exports = {
    OPEN_STATUSES, REFERENCE_PREFIX,
    baseAccessActive, addonCovers, entitlementFor, currentAddon, tenantEntitlement,
    assertPlanMatchesConfig, startCheckout, confirmCheckout, cancelAddon, reconcileAddon, deriveAddonState,
    handleAddonWebhook, findAddonForEvent, grantComplimentary, endComplimentary, publicAddon, notifyTenant,
    _resetPlanCache: () => { planCache = { planId: null, checkedAt: 0, problem: null }; },
};
