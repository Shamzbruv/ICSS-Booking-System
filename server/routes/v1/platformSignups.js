/**
 * Platform signups — /api/v1/platform/signups (mounted under platform.js: authenticate + requirePlatformOwner).
 *
 * Lists recent signups and lets the Platform Owner activate one that was paid outside PayPal, for
 * example when a business cannot use PayPal and pays through a Fygaro subscription link instead.
 * Activation marks the signup as paid by manual billing and runs the normal provisioning job, so the
 * business gets its account, starter services (or reserved website) and the "platform ready" email.
 * The business then signs in with the email and password it chose at signup.
 */
const express = require('express');
const crypto = require('node:crypto');
const db = require('../../db/connection');
const { logAudit } = require('../../services/audit');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ownerOnly(req, res, next) {
    if (req.user.role !== 'platform_owner') return res.status(403).json({ error: 'Only the Platform Owner can change a signup.' });
    next();
}

// GET /api/v1/platform/signups?q= — signups from the last 30 days, newest first.
router.get('/', async (req, res) => {
    try {
        const search = String(req.query.q || '').trim().toLowerCase().slice(0, 120);
        const { rows } = await db.query(
            `SELECT ps.id, ps.tenant_name, ps.admin_email, ps.admin_owner_name, ps.signup_tier, ps.status,
                    ps.created_at, ps.payment_verified_at, ps.tenant_slug, ps.billing_method, ps.manual_payment_reference,
                    (ps.paypal_subscription_id IS NOT NULL) AS paid_with_paypal, ps.paypal_subscription_id, th.name AS theme_name,
                    (ps.status = 'payment_verified' AND COALESCE(pj.status, 'pending') = 'pending'
                       AND ps.payment_verified_at < NOW() - INTERVAL '10 minutes') AS stuck,
                    pj.status AS job_status, pj.error_message AS job_error
             FROM pending_signups ps
             LEFT JOIN themes th ON th.id = ps.theme_id
             LEFT JOIN provisioning_jobs pj ON pj.signup_token = ps.signup_token
             WHERE ps.created_at > NOW() - INTERVAL '30 days'
               AND ($1 = '' OR lower(ps.admin_email) LIKE '%' || $1 || '%' OR lower(ps.tenant_name) LIKE '%' || $1 || '%')
             ORDER BY ps.created_at DESC LIMIT 200`,
            [search]);
        res.json({ signups: rows });
    } catch (err) {
        console.error('[Platform/Signups]', err.message);
        res.status(500).json({ error: 'Failed to load signups.' });
    }
});

// POST /api/v1/platform/signups/:id/activate — { reference, confirm: true }
router.post('/:id/activate', ownerOnly, async (req, res) => {
    const id = String(req.params.id || '');
    if (!UUID.test(id)) return res.status(400).json({ error: 'Unknown signup.' });
    const reference = String(req.body?.reference || '').trim().slice(0, 200);
    if (reference.length < 3) return res.status(400).json({ error: 'Write where they paid (for example "Fygaro subscription link"). It is kept in the audit log.' });
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the activation.' });

    try {
        const signup = await db.transaction(async client => {
            const { rows } = await client.query('SELECT * FROM pending_signups WHERE id = $1 FOR UPDATE', [id]);
            const row = rows[0];
            if (!row) throw Object.assign(new Error('Signup not found.'), { status: 404 });
            if (row.status === 'provisioned') throw Object.assign(new Error('This business is already active.'), { status: 409 });
            if (row.status === 'provisioning') throw Object.assign(new Error('This signup is being set up right now. Refresh in a minute.'), { status: 409 });
            if (row.paypal_subscription_id) throw Object.assign(new Error('This signup was paid through PayPal. Use "Replay provisioning" on the business instead.'), { status: 409 });
            await client.query(
                `UPDATE pending_signups SET status = 'payment_verified', payment_verified_at = NOW(), billing_method = 'manual',
                        manual_payment_reference = $2, expires_at = GREATEST(expires_at, NOW() + INTERVAL '1 day')
                 WHERE id = $1`,
                [id, reference]);
            return row;
        });

        const { enqueueProvisioningJob } = require('../../services/provisioning');
        await enqueueProvisioningJob(signup.tenant_slug || null, signup.signup_token, `manual-billing:${crypto.randomUUID()}`, { manual_billing: true });
        await logAudit({
            userId: req.user.id, action: 'platform.signup_activated_manual_billing', entity: 'pending_signup', entityId: id,
            metadata: { tenantName: signup.tenant_name, email: signup.admin_email, tier: signup.signup_tier, reference },
            ipAddress: req.ip
        });
        res.json({ activated: true });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Platform/Signups/Activate]', err.message);
        res.status(500).json({ error: 'Failed to activate the signup.' });
    }
});

// POST /api/v1/platform/signups/:id/delete — { confirm: true }
// Removes a signup that never became a business (a test, an abandoned or a duplicate attempt).
// A PayPal subscription attached to it is cancelled first, so nobody is billed for an account
// that will not exist. Active businesses are managed from Tenants instead.
router.post('/:id/delete', ownerOnly, async (req, res) => {
    const id = String(req.params.id || '');
    if (!UUID.test(id)) return res.status(400).json({ error: 'Unknown signup.' });
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Please confirm the deletion.' });
    try {
        const found = await db.query('SELECT * FROM pending_signups WHERE id = $1', [id]);
        const signup = found.rows[0];
        if (!signup) return res.status(404).json({ error: 'Signup not found.' });
        if (signup.status === 'provisioned') return res.status(409).json({ error: 'This business is active. Suspend or remove it from Tenants instead.' });
        if (signup.status === 'provisioning') return res.status(409).json({ error: 'This signup is being set up right now. Refresh in a minute.' });

        let paypal = null;
        if (signup.paypal_subscription_id) {
            const { cancelSubscriptionIfBillable } = require('../../services/paypalApi');
            try {
                const billed = await db.query('SELECT slug FROM tenants WHERE paypal_subscription_id = $1 LIMIT 1', [signup.paypal_subscription_id]);
                paypal = billed.rows.length
                    ? `kept (business ${billed.rows[0].slug} is billed on it)`
                    : await cancelSubscriptionIfBillable(signup.paypal_subscription_id, 'ICSS Bookings signup was removed');
            } catch (err) {
                console.error('[Platform/Signups/Delete] PayPal cancel failed:', err.message);
                return res.status(502).json({ error: `PayPal did not cancel subscription ${signup.paypal_subscription_id}, so nothing was deleted. Try again, or cancel it in PayPal first.` });
            }
        }

        const removed = await db.transaction(async client => {
            const locked = await client.query('SELECT status FROM pending_signups WHERE id = $1 FOR UPDATE', [id]);
            if (!locked.rows.length) return false;
            if (['provisioned', 'provisioning'].includes(locked.rows[0].status)) throw Object.assign(new Error('This signup changed while deleting. Refresh and try again.'), { status: 409 });
            await client.query('DELETE FROM provisioning_jobs WHERE signup_token = $1', [signup.signup_token]);
            await client.query('DELETE FROM pending_signups WHERE id = $1', [id]);
            return true;
        });
        if (removed) {
            await logAudit({
                userId: req.user.id, action: 'platform.signup_deleted', entity: 'pending_signup', entityId: id,
                metadata: { tenantName: signup.tenant_name, email: signup.admin_email, status: signup.status, paypalSubscription: signup.paypal_subscription_id || null, paypal },
                ipAddress: req.ip
            });
        }
        res.json({ deleted: true, paypal });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Platform/Signups/Delete]', err.message);
        res.status(500).json({ error: 'Failed to delete the signup.' });
    }
});

module.exports = router;
