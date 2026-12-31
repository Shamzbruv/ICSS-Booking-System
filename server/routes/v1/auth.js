/**
 * Auth Routes — /api/v1/auth
 * Login, Register, and Token Refresh
 */

const { canManageConsultations } = require('../../services/consultationAccess');
const express = require('express');
const router  = express.Router();
const bcrypt  = require('bcryptjs');
const { query, transaction } = require('../../db/connection');
const { signToken, authenticate } = require('../../middleware/auth');
const { authLimiter } = require('../../middleware/rateLimiter');
const crypto = require('crypto');
const { sendPasswordResetEmail } = require('../../services/email');

// POST /api/v1/auth/register
// Register a new user under a specific tenant
router.post('/register', authLimiter, async (req, res) => {
    const { email, password, name, tenantSlug } = req.body;

    if (!email || !password || !tenantSlug) {
        return res.status(400).json({ error: 'email, password, and tenantSlug are required.' });
    }

    if (password.length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }

    try {
        // Resolve tenant
        const tenantResult = await query(
            `SELECT id FROM tenants WHERE slug = $1 AND active = true`, [tenantSlug]
        );
        if (tenantResult.rows.length === 0) {
            return res.status(404).json({ error: 'Tenant not found.' });
        }
        const tenantId = tenantResult.rows[0].id;

        const passwordHash = await bcrypt.hash(password, 12);

        const result = await query(
            `INSERT INTO users (tenant_id, email, password_hash, name, role)
             VALUES ($1, $2, $3, $4, 'customer')
             RETURNING id, email, name, role, tenant_id`,
            [tenantId, email.toLowerCase().trim(), passwordHash, name || '']
        );

        const user = result.rows[0];
        const token = signToken({
            id:        user.id,
            email:     user.email,
            role:      user.role,
            tenant_id: user.tenant_id
        });

        res.status(201).json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });

    } catch (err) {
        if (err.code === '23505') { // Unique violation
            return res.status(409).json({ error: 'An account with this email already exists.' });
        }
        console.error('[Auth/Register]', err.message);
        res.status(500).json({ error: 'Registration failed. Please try again.' });
    }
});

// POST /api/v1/auth/login
router.post('/login', authLimiter, async (req, res) => {
    const { email, password, tenantSlug, rememberMe } = req.body;

    if (!email || !password) {
        return res.status(400).json({ error: 'email and password are required.' });
    }

    // Token lifespan: 30 days if "Keep me signed in", otherwise 7 days
    const tokenExpiry = rememberMe ? '30d' : '7d';

    try {
        // ── Platform-level login — no tenant association required ─────────────
        if (!tenantSlug) {
            const ownerRes = await query(
                `SELECT id, email, name, role, password_hash FROM users
                 WHERE email = $1 AND role IN ('platform_owner', 'developer_admin', 'platform_partner') AND active = true`,
                [email.toLowerCase().trim()]
            );

            if (ownerRes.rows.length > 0) {
                const owner = ownerRes.rows[0];
                const valid = await bcrypt.compare(password, owner.password_hash);
                if (!valid) return res.status(401).json({ error: 'Invalid email or password.' });

                const token = signToken({ id: owner.id, email: owner.email, role: owner.role }, tokenExpiry);
                return res.json({ token, user: { id: owner.id, email: owner.email, name: owner.name, role: owner.role, consultationsAccess: canManageConsultations(owner) } });
            }
        }

        // ── Standard tenant-scoped login ──────────────────────────────────────
        let tenantFilter = '';
        let params = [email.toLowerCase().trim()];

        if (tenantSlug) {
            const tenantResult = await query(
                `SELECT id FROM tenants WHERE slug = $1 AND active = true`, [tenantSlug]
            );
            if (tenantResult.rows.length === 0) {
                return res.status(401).json({ error: 'We could not find that Business Handle. Check the spelling, or leave it blank if you have one business.', requiresHandle: true });
            }
            tenantFilter = ` AND u.tenant_id = $2`;
            params.push(tenantResult.rows[0].id);
        }

        const result = await query(
            `SELECT u.id, u.email, u.name, u.role, u.password_hash, u.tenant_id, t.slug AS tenant_slug
             FROM users u
             JOIN tenants t ON t.id = u.tenant_id
             WHERE u.email = $1 AND u.active = true${tenantFilter}`,
            params
        );

        if (result.rows.length === 0) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        // If multiple accounts share the same email across tenants, prompt for handle
        if (result.rows.length > 1) {
            return res.status(409).json({
                error: 'Multiple accounts found for this email. Please enter your Business Handle to continue.',
                requiresHandle: true
            });
        }

        const user = result.rows[0];
        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) {
            return res.status(401).json({ error: 'Invalid email or password.' });
        }

        const token = signToken({
            id:          user.id,
            email:       user.email,
            role:        user.role,
            tenant_id:   user.tenant_id,
            tenant_slug: user.tenant_slug
        }, tokenExpiry);

        res.json({
            token,
            user: {
                id:          user.id,
                email:       user.email,
                name:        user.name,
                role:        user.role,
                tenant_slug: user.tenant_slug
            }
        });

    } catch (err) {
        console.error('[Auth/Login]', err.message);
        res.status(500).json({ error: 'Login failed. Please try again.' });
    }
});


// GET /api/v1/auth/me — Get current user profile
router.get('/me', authenticate, async (req, res) => {
    try {
        const result = await query(
            `SELECT u.id, u.email, u.name, u.role, u.created_at, t.name AS tenant_name, t.slug AS tenant_slug, t.plan_id
             FROM users u
             LEFT JOIN tenants t ON t.id = u.tenant_id
             WHERE u.id = $1`,
            [req.user.id]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'User not found.' });
        }
        const user = result.rows[0];
        res.json({ user: { ...user, consultationsAccess: canManageConsultations(user) } });
    } catch (err) {
        console.error('[Auth/Me]', err.message);
        res.status(500).json({ error: 'Failed to fetch user profile.' });
    }
});

// An invitation links to the account's standard sign-in and email recovery. It cannot sign in a user.
router.post('/existing-account-setup', authLimiter, async (req, res) => {
    const { findAccountSetup, scheduledInvoice } = require('../../services/privateAccountSetup');
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    const invite = findAccountSetup(req.body?.token);
    if (!invite) return res.status(404).json({ error: 'This account setup link is invalid or has expired.' });
    try {
        const { rows: [tenant] } = await query(
            `SELECT t.name, t.slug, t.subscription_status, t.paypal_subscription_id,
                    t.created_at + make_interval(days => $2::int) AS trial_ends_at,
                    (NULLIF(t.paypal_subscription_id, '') IS NOT NULL OR NULLIF(t.stripe_subscription_id, '') IS NOT NULL)
                      AND COALESCE(t.subscription_status, 'trial') NOT IN ('canceled', 'expired') AS has_online_subscription
             FROM tenants t
             WHERE t.slug = $1 AND t.active = true AND NOT t.is_test_account
               AND EXISTS (SELECT 1 FROM users u WHERE u.tenant_id = t.id AND u.role = 'tenant_admin' AND u.active = true)`,
            [invite.slug, invite.trialDays]);
        if (!tenant) return res.status(404).json({ error: 'This account setup link is invalid or has expired.' });
        const isTrial = tenant.subscription_status === 'trial' && invite.trialDays > 0;
        let paypalStatus = null;
        let paypalNextBillingAt = null;
        if (tenant.paypal_subscription_id && tenant.has_online_subscription) {
            try {
                const subscription = await require('../../services/paypalApi').getSubscription(tenant.paypal_subscription_id);
                const status = subscription.status;
                paypalStatus = ['ACTIVE', 'APPROVED', 'APPROVAL_PENDING', 'SUSPENDED', 'CANCELLED', 'EXPIRED'].includes(status)
                    ? status : 'UNKNOWN';
                const nextBilling = subscription.billing_info?.next_billing_time;
                if (typeof nextBilling === 'string' && Number.isFinite(Date.parse(nextBilling))) {
                    paypalNextBillingAt = new Date(nextBilling).toISOString();
                }
            } catch (err) {
                paypalStatus = err.status === 404 ? 'NOT_FOUND' : 'UNVERIFIED';
            }
        }
        res.json({
            name: tenant.name,
            signInUrl: '/admin/login.html?tenant=' + encodeURIComponent(tenant.slug),
            resetUrl: '/forgot-password?tenant=' + encodeURIComponent(tenant.slug),
            trialEndsAt: isTrial ? tenant.trial_ends_at : null,
            invoice: scheduledInvoice(invite.invoice, tenant, isTrial ? tenant.trial_ends_at : null),
            existingPaymentSetup: Boolean(tenant.has_online_subscription),
            paypalStatus,
            paypalNextBillingAt
        });
    } catch (err) {
        console.error('[Auth/ExistingAccountSetup]', err.code || err.name);
        res.status(500).json({ error: 'Account setup could not be loaded. Please try again.' });
    }
});

// A separately provisioned, short-lived operator grant can read the contact needed
// to issue an invoice. A customer's private account setup link cannot use this endpoint.
router.post('/billing-contact-lookup', authLimiter, async (req, res) => {
    const { findAccountSetup } = require('../../services/privateAccountSetup');
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    const invite = findAccountSetup(req.body?.token, { PRIVATE_ACCOUNT_SETUP: process.env.PRIVATE_BILLING_CONTACT_LOOKUP });
    if (!invite) return res.status(404).json({ error: 'Billing contact lookup is unavailable.' });
    try {
        const { rows: [contact] } = await query(
            `WITH active_admins AS (
                 SELECT u.email FROM users u JOIN tenants t ON t.id = u.tenant_id
                 WHERE t.slug = $1 AND t.active = true AND NOT t.is_test_account
                   AND u.active = true AND u.role = 'tenant_admin'
             ), registered_contact AS (
                 SELECT a.email FROM active_admins a JOIN pending_signups p
                   ON p.tenant_slug = $1 AND LOWER(p.admin_email) = LOWER(a.email) AND p.status = 'provisioned'
                 ORDER BY p.created_at DESC LIMIT 1
             )
             SELECT email FROM registered_contact
             UNION ALL
             SELECT MIN(email) FROM active_admins WHERE NOT EXISTS (SELECT 1 FROM registered_contact)
             HAVING COUNT(*) = 1`,
            [invite.slug]);
        if (!contact?.email) return res.status(404).json({ error: 'A single active account contact could not be verified.' });
        res.json({ email: contact.email });
    } catch (err) {
        console.error('[Auth/BillingContactLookup]', err.code || err.name);
        res.status(500).json({ error: 'Billing contact lookup could not be completed.' });
    }
});

// POST /api/v1/auth/forgot-password
router.post('/forgot-password', authLimiter, async (req, res) => {
    const { email, tenant_slug, tenantSlug } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required.' });
    const requestedTenantSlug = String(tenant_slug || tenantSlug || '').trim().toLowerCase() || null;

    try {
        const userRes = await query(
            `SELECT u.id,u.role,u.tenant_id FROM users u LEFT JOIN tenants t ON t.id=u.tenant_id
             WHERE LOWER(u.email)=LOWER($1) AND u.active=true
               AND (($2::text IS NOT NULL AND t.slug=$2) OR $2::text IS NULL)
             ORDER BY u.created_at`,
            [email.toLowerCase().trim(), requestedTenantSlug]
        );
        
        // We always return generic success message to prevent email enumeration
        if (userRes.rows.length === 1) {
            const user = userRes.rows[0];
            
            // Invalidate any older reset tokens for this user
            await query(`UPDATE password_reset_tokens SET used = true WHERE user_id = $1`, [user.id]);
            
            // Generate standard crypto token
            const rawToken = crypto.randomBytes(32).toString('hex');
            
            // Hash token with SHA-256 for secure storage
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
            
            // Store hashed token (expires in 1 hour)
            await query(
                `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
                 VALUES ($1, $2, NOW() + INTERVAL '1 hour')`,
                [user.id, tokenHash]
            );

            // Determine base URL safely
            const baseUrl = String(process.env.PUBLIC_APP_URL || process.env.BASE_URL || 'https://icssbookings.com').replace(/\/$/, '');
            const resetUrl = `${baseUrl}/reset-password?token=${rawToken}&email=${encodeURIComponent(email.toLowerCase().trim())}`;

            // Send Email
            await sendPasswordResetEmail(email, resetUrl);

            // Audit log
            try {
                await query(
                    `INSERT INTO audit_log (actor_user_id, tenant_id, action, entity, metadata, ip_address)
                     VALUES ($1, $2, 'password_reset_requested', 'user', $3, $4)`,
                    [user.id, user.tenant_id || null, JSON.stringify({ email: email }), req.ip]
                );
            } catch (e) { console.error('[Auth/AuditLog]', e.message); }
        }

        res.json({ message: 'If an account exists with that email, a password reset link has been sent.' });
    } catch (err) {
        console.error('[Auth/ForgotPassword]', err.message);
        res.status(500).json({ error: 'Failed to process request.' });
    }
});

// POST /api/v1/auth/reset-password
router.post('/reset-password', authLimiter, async (req, res) => {
    const { email, token, newPassword } = req.body;
    if (!email || !token || !newPassword) return res.status(400).json({ error: 'Missing required fields.' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    try {
        // Hash incoming raw token for lookup
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

        const passwordHash = await bcrypt.hash(newPassword, 12);
        const user = await transaction(async (client) => {
            const tokenRes = await client.query(
                `SELECT prt.id,prt.user_id,u.tenant_id FROM password_reset_tokens prt JOIN users u ON u.id=prt.user_id
                 WHERE prt.token_hash=$1 AND prt.used=false AND prt.expires_at>NOW() AND LOWER(u.email)=LOWER($2)
                 FOR UPDATE OF prt`,
                [tokenHash,email.toLowerCase().trim()]
            );
            if (tokenRes.rows.length === 0) {
                const invalidToken = new Error('Invalid or expired token.');
                invalidToken.status = 400;
                throw invalidToken;
            }

            const resolvedUser = { id:tokenRes.rows[0].user_id, tenant_id:tokenRes.rows[0].tenant_id };
            await client.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [passwordHash, resolvedUser.id]);
            // A successful reset invalidates every outstanding link for the account.
            await client.query(`UPDATE password_reset_tokens SET used = true WHERE user_id = $1 AND used = false`, [resolvedUser.id]);
            return resolvedUser;
        });

        // End active impersonation sessions safely if user is platform owner
        try {
            await query(`UPDATE impersonation_sessions SET revoked_at = NOW() WHERE actor_user_id = $1 AND revoked_at IS NULL`, [user.id]);
        } catch (e) {}

        // Audit log
        try {
            await query(
                `INSERT INTO audit_log (actor_user_id, tenant_id, action, entity, metadata, ip_address)
                 VALUES ($1, $2, 'password_reset_completed', 'user', '{}', $3)`,
                [user.id, user.tenant_id || null, req.ip]
            );
        } catch (e) { console.error('[Auth/AuditLog]', e.message); }

        res.json({ success: true, message: 'Password has been successfully reset. You can now log in.' });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Auth/ResetPassword]', err.message);
        res.status(500).json({ error: 'Failed to process request.' });
    }
});

module.exports = router;
