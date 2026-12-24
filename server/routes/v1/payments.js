/**
 * Payments Routes — /api/v1/payments
 * PayPal subscriptions and retired-provider compatibility responses.
 */

const express = require('express');
const router  = express.Router();
const crypto  = require('crypto');
const https   = require('https');
const { query }  = require('../../db/connection');
const { retiredStarterNames } = require('../../db/careerStarters');
const { paymentLimiter } = require('../../middleware/rateLimiter');
const { enqueueProvisioningJob } = require('../../services/provisioning');
const { enqueueEmailOutbox } = require('../../services/emailOutbox');
const { getPayPalSignupConfig, normalizeInternalSignupPlanId, validateProfessionalPlan, signupConfigForPending } = require('../../services/paypalConfig');
const { verifySignupSubscription, getPlan, cancelSubscriptionIfBillable } = require('../../services/paypalApi');
const { getCustomDomainConfig, provisioningConfigProblems } = require('../../services/customDomainConfig');
const CURRENT_TERMS_VERSION = '2026-05-05';

// Helper to enforce webhook idempotency
async function checkIdempotency(provider, eventId, payload) {
    if (!eventId) return true; // Cannot verify
    try {
        await query(
            `INSERT INTO idempotency_keys (provider, event_id, payload) VALUES ($1, $2, $3)`,
            [provider, eventId, JSON.stringify(payload || {})]
        );
        return true; // Successfully inserted, proceed
    } catch (e) {
        if (e.code === '23505') { // Unique constraint violation
            return false; // Already processed
        }
        throw e;
    }
}

async function sendSignupWelcomeEmailOnce(signupToken, signupConfig = null) {
    if (!signupToken) return false;
    const pendingRes = await query(
            `SELECT admin_email, admin_owner_name, tenant_name, signup_tier, paypal_checkout_plan_id, paypal_checkout_trial_days
             FROM pending_signups
             WHERE signup_token = $1`,
            [signupToken]
        );
    if (!pendingRes.rows.length) return false;
    const signup = pendingRes.rows[0];
    signupConfig ||= signupConfigForPending(signup);
    await enqueueEmailOutbox({
        messageType:'signup_received',dedupeKey:`signup_received:${signupToken}`,recipient:signup.admin_email,
        payload:{ firstName:(signup.admin_owner_name || signup.admin_email).split(' ')[0],tenantName:signup.tenant_name,options:{ trialDays:signupConfig.trialDays,monthlyPriceUsd:signupConfig.monthlyPriceUsd } }
    });
    return true;
}

// POST /api/v1/payments/stripe/webhook
router.post('/stripe/webhook', async (req, res) => {
    res.status(410).json({ error:'Stripe webhook processing is disabled until signed webhook verification is configured.' });
});

// ── PayPal Webhook Signature Verification ─────────────────────────────────────
// Implements PayPal's CRC32-based verification algorithm:
// https://developer.paypal.com/docs/api-basics/notifications/webhooks/notification-messages/

/**
 * Compute CRC32 of a buffer. Used as part of PayPal's signature check.
 */
function crc32(buf) {
    const table = [];
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table.push(c >>> 0);
    }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xFF];
    }
    return ((crc ^ 0xFFFFFFFF) >>> 0);
}

const PAYPAL_CERT_HOSTS = new Set([
    'api.paypal.com', 'api-m.paypal.com', 'api.sandbox.paypal.com', 'api-m.sandbox.paypal.com', 'www.paypalobjects.com',
]);
const certCache = new Map();

/** Exact-host check: rejects look-alikes such as https://api.paypal.com.evil.example or user@host tricks. */
function trustedCertUrl(raw) {
    let url;
    try { url = new URL(String(raw || '')); } catch { return null; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!PAYPAL_CERT_HOSTS.has(url.hostname.toLowerCase())) return null;
    return url;
}

/**
 * Fetch a PEM certificate from PayPal. No redirects, bounded size and time, cached per URL.
 */
function fetchCert(rawUrl) {
    const url = trustedCertUrl(rawUrl);
    if (!url) return Promise.reject(new Error('Untrusted cert URL (signature check refused).'));
    const cached = certCache.get(url.href);
    if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return Promise.resolve(cached.pem);
    return new Promise((resolve, reject) => {
        const request = https.get(url, { timeout: 10000 }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`PayPal certificate request failed (${res.statusCode}); signature not verified.`)); }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => {
                data += chunk;
                if (data.length > 64 * 1024) { request.destroy(); reject(new Error('PayPal certificate too large; signature not verified.')); }
            });
            res.on('end', () => {
                if (!data.includes('BEGIN CERTIFICATE')) return reject(new Error('PayPal certificate is invalid; signature not verified.'));
                certCache.set(url.href, { pem: data, at: Date.now() });
                resolve(data);
            });
        });
        request.on('timeout', () => request.destroy(new Error('PayPal certificate request timed out; signature not verified.')));
        request.on('error', reject);
    });
}

async function verifyPayPalWebhookSignature(req) {
    const webhookId = process.env.PAYPAL_WEBHOOK_ID;
    if (!webhookId) {
        throw new Error('PayPal webhook verification is unavailable: PAYPAL_WEBHOOK_ID is not configured.');
    }

    const transmissionId   = req.headers['paypal-transmission-id'];
    const transmissionTime = req.headers['paypal-transmission-time'];
    const certUrl          = req.headers['paypal-cert-url'];
    const authAlgo         = req.headers['paypal-auth-algo'];
    const transmissionSig  = req.headers['paypal-transmission-sig'];

    if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
        throw new Error('Missing required PayPal webhook signature headers.');
    }

    // Step 1: Compute CRC32 of the raw body
    const rawBody = req.rawBody || JSON.stringify(req.body);
    const bodyCrc32 = crc32(Buffer.from(rawBody)).toString();

    // Step 2: Build the verification string
    const verificationString = `${transmissionId}|${transmissionTime}|${webhookId}|${bodyCrc32}`;

    // Step 3: Fetch the PayPal certificate and extract the public key
    const certPem = await fetchCert(certUrl);

    // Step 4: Verify the signature against the verification string
    const sigBuffer  = Buffer.from(transmissionSig, 'base64');
    const hashAlgo   = authAlgo.replace('withRSA', '').replace('RSA-', '').toLowerCase();
    const isValid    = crypto.createVerify(hashAlgo)
        .update(verificationString)
        .verify(certPem, sigBuffer);

    if (!isValid) {
        throw new Error('PayPal webhook signature verification FAILED. Possible forgery attempt.');
    }

    console.log('[PayPal Webhook] Signature verified successfully.');
    return true;
}

// POST /api/v1/payments/paypal/webhook
// Cancel a signup subscription that will never get an account (a duplicate, or one whose signup
// was deleted). Never touches a subscription that an existing business is billed on.
async function cancelStraySignupSubscription(subscriptionId, reason) {
    const owner = await query(
        `SELECT slug FROM tenants WHERE paypal_subscription_id = $1
         UNION ALL SELECT tenant_slug FROM pending_signups WHERE paypal_subscription_id = $1 AND status = 'provisioned' LIMIT 1`,
        [subscriptionId]);
    if (owner.rows.length) return `kept (belongs to ${owner.rows[0].slug || 'a business'})`;
    return cancelSubscriptionIfBillable(subscriptionId, reason);
}

router.post('/paypal/webhook', async (req, res) => {
    let claimedEventId = null;
    try {
        await verifyPayPalWebhookSignature(req);

        const paypalEvent = req.body;
        if (!paypalEvent?.id || !paypalEvent?.event_type) throw new Error('Missing required PayPal event identity.');
        
        const isNew = await checkIdempotency('paypal', paypalEvent.id, paypalEvent);
        if (!isNew) {
            console.log(`[PayPal Webhook] Duplicate event ${paypalEvent.id} ignored.`);
            return res.json({ received: true, duplicate: true });
        }
        claimedEventId = paypalEvent.id;

        // Custom Domain add-on events are handled first and never reach base billing or signup provisioning.
        const { handleAddonWebhook } = require('../../services/customDomainBilling');
        if (await handleAddonWebhook(paypalEvent)) {
            return res.json({ received: true, addon: true });
        }

        const { handlePayPalWebhookEvent } = require('../../services/subscription');
        await handlePayPalWebhookEvent(paypalEvent);

        // Enqueue to pg-boss for double-entry ledger processing (Phase 2)
        const { enqueue } = require('../../services/queue');
        await enqueue('paypal-webhooks', paypalEvent);

        // Also enqueue a provisioning job in case this is a CREATED / ACTIVATED event
        if (paypalEvent.event_type === 'BILLING.SUBSCRIPTION.ACTIVATED' || paypalEvent.event_type === 'BILLING.SUBSCRIPTION.CREATED') {
             const custom_id = paypalEvent.resource?.custom_id; // This is now our signup_token
             if (custom_id) {
                 // Custom ID is the signup_token.
                 // We don't try to parse it as JSON. We just enqueue it securely.
                 const pendingRes = await query(`SELECT tenant_slug, signup_tier, paypal_checkout_plan_id, paypal_checkout_trial_days, paypal_subscription_id, status FROM pending_signups WHERE signup_token = $1`, [custom_id]);
                 if (pendingRes.rows.length > 0) {
                         const slug = pendingRes.rows[0].tenant_slug || null;
                         const pending = pendingRes.rows[0];
                         const signupConfig = signupConfigForPending(pending);
                         if (pending.status === "provisioned") return res.json({received:true});
                         if ((pending.paypal_subscription_id && pending.paypal_subscription_id !== paypalEvent.resource?.id) || pending.status === 'duplicate') {
                             // A second PayPal subscription for one signup would bill the business twice.
                             const outcome = await cancelStraySignupSubscription(paypalEvent.resource?.id, 'Duplicate ICSS Bookings signup subscription');
                             console.warn(`[PayPal Webhook] Extra subscription ${paypalEvent.resource?.id} for one signup: ${outcome}.`);
                             return res.json({ received: true, duplicate: true });
                         }
                         if (pending.signup_tier === "professional" && paypalEvent.resource?.status !== "ACTIVE") return res.json({received:true});
                         if (paypalEvent.resource?.plan_id !== signupConfig.planId || !paypalEvent.resource?.id) {
                             throw new Error('Verified PayPal event does not match the configured signup plan.');
                         }
                         const verified = await query(
                             `UPDATE pending_signups SET status='payment_verified',paypal_subscription_id=$2,payment_verified_at=NOW()
                              WHERE signup_token=$1 AND expires_at>NOW() AND status<>'provisioned' RETURNING id`,
                             [custom_id,paypalEvent.resource.id]
                         );
                         if (!verified.rows.length) throw new Error('The signup session is expired or has already been provisioned.');
                         await enqueueProvisioningJob(slug, custom_id, paypalEvent.id, paypalEvent.resource);
                         await sendSignupWelcomeEmailOnce(custom_id, signupConfig).catch((err) => {
                             console.error('[PayPal Webhook] Failed to send signup welcome email:', err.message);
                         });
                 } else {
                     // The signup was deleted by the Platform Owner, so no account will be made for this
                     // subscription. Stop it rather than bill for nothing, and stop PayPal retrying.
                     const outcome = await cancelStraySignupSubscription(paypalEvent.resource?.id, 'ICSS Bookings signup was removed');
                     console.warn(`[PayPal Webhook] Subscription ${paypalEvent.resource?.id} has no signup: ${outcome}.`);
                 }
             }
        }
        res.json({received: true});
    } catch (e) {
        console.error('[PayPal Webhook Error]', e);
        if (claimedEventId) {
            await query(`DELETE FROM idempotency_keys WHERE provider='paypal' AND event_id=$1`, [claimedEventId]).catch(err => {
                console.error('[PayPal Webhook] Could not release failed event claim:', err.message);
            });
        }
        // Differentiate between 400 validation errors and 500 processing errors
        const isValidation = e.message.includes('signature') || e.message.includes('Missing required') || e.message.includes('forgery');
        res.status(isValidation ? 400 : 500).send(`Webhook Error: ${e.message}`);
    }
});

// POST /api/v1/payments/paypal/approve
// Manual trigger from frontend to ensure provisioning starts immediately
// without waiting for the async webhook (which might fail locally).
router.post('/paypal/approve', paymentLimiter, async (req, res) => {
    try {
        const { signup_token, subscription_id } = req.body;
        if (!signup_token || !subscription_id) return res.status(400).json({ error: 'signup_token and subscription_id are required.' });

        const pendingRes = await query(
            `SELECT tenant_slug,admin_email,admin_owner_name,tenant_name,status,expires_at,paypal_subscription_id,signup_tier,paypal_checkout_plan_id,paypal_checkout_trial_days
             FROM pending_signups
             WHERE signup_token = $1 AND expires_at>NOW()`,
            [signup_token]
        );
        if (!pendingRes.rows.length) return res.status(404).json({ error:'Signup session not found or expired.' });
        const pending = pendingRes.rows[0];
        if (pending.paypal_subscription_id && pending.paypal_subscription_id !== subscription_id) return res.status(409).json({ error:'This signup is already bound to another PayPal subscription.' });
        if (pending.status === 'provisioned') return res.json({ success:true, duplicate:true, status:'provisioned' });
        const signupConfig = signupConfigForPending(pending);
        if (!signupConfig.planId) return res.status(503).json({ error:'PayPal signup plan is not configured.' });
        const subscription = await verifySignupSubscription({ subscriptionId:subscription_id, signupToken:signup_token, expectedPlanId:signupConfig.planId });
        if (pending.signup_tier === "professional" && subscription.status !== "ACTIVE") return res.status(409).json({error:"PayPal has not activated your Professional subscription yet."});
        await query(`UPDATE pending_signups SET status='payment_verified',paypal_subscription_id=$2,payment_verified_at=NOW() WHERE signup_token=$1`, [signup_token,subscription.id]);
        await enqueueProvisioningJob(pending.tenant_slug || null, signup_token, subscription.id, {
            manual_trigger:true, paypal_subscription_id:subscription.id, paypal_plan_id:subscription.plan_id
        });
        await sendSignupWelcomeEmailOnce(signup_token, signupConfig).catch(err => console.error('[PayPal Approve/Email]', err.message));
        res.json({ success:true, status:'payment_verified' });
    } catch (e) {
        console.error('[PayPal Approve Error]', e);
        res.status(e.status || 500).json({ error: e.status && e.status < 500 ? e.message : 'PayPal subscription verification failed.' });
    }
});

function professionalCheckoutReady() {
    const config = getPayPalSignupConfig('professional');
    const domain = getCustomDomainConfig();
    return Boolean(domain.enabled && !provisioningConfigProblems(domain).length &&
        process.env.PAYPAL_WEBHOOK_ID && process.env.PAYPAL_SECRET && config.clientId &&
        config.planId && config.planId !== domain.planId && config.planId !== domain.basePlanId);
}
router.get('/paypal/signup-availability', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ professional: professionalCheckoutReady() });
});

// POST /api/v1/payments/paypal/create-subscription
// This endpoint is used by the frontend setup form to securely lodge the tenant config,
// generate a token, and return it. The frontend will pass this token to the PayPal JS SDK.
router.post('/paypal/create-subscription', paymentLimiter, async (req, res) => {
    try {
        const {
            tenant_name, admin_email, admin_password,
            admin_owner_name, theme_id, plan_id,
            terms_accepted, terms_version
        } = req.body;

        const normalizedTenantName = String(tenant_name || '').trim();
        const normalizedOwnerName = String(admin_owner_name || '').trim();
        const normalizedEmail = String(admin_email || '').trim().toLowerCase();
        if (!normalizedTenantName || !normalizedEmail || !admin_password || !normalizedOwnerName) {
            return res.status(400).json({ error: 'Missing required onboarding fields.' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(normalizedEmail) || normalizedEmail.length > 254) {
            return res.status(400).json({ error: 'Please enter a valid email address.' });
        }
        if (normalizedTenantName.length < 2 || normalizedTenantName.length > 120 || normalizedOwnerName.length < 2 || normalizedOwnerName.length > 120) return res.status(400).json({ error:'Business and owner names must be between 2 and 120 characters.' });
        if (String(admin_password).length < 8 || String(admin_password).length > 128 || !/[A-Za-z]/.test(admin_password) || !/\d/.test(admin_password)) return res.status(400).json({ error:'Password must be 8–128 characters and include a letter and number.' });

        if (terms_accepted !== true) {
            return res.status(400).json({ error: 'You must accept the Terms & Conditions before creating an account.' });
        }

        if (terms_version !== CURRENT_TERMS_VERSION) {
            return res.status(400).json({ error: 'The Terms & Conditions version is invalid or outdated. Please refresh and try again.' });
        }

        const bcrypt = require('bcryptjs');
        const hash = await bcrypt.hash(admin_password, 12);
        const signupTier = plan_id === "professional" ? "professional" : "standard";
        const signupConfig = getPayPalSignupConfig(signupTier);
        if (signupTier === "professional") {
            if (!professionalCheckoutReady()) return res.status(503).json({error:"Professional checkout is being prepared. Please check back soon."});
            signupConfig.trialDays = validateProfessionalPlan(await getPlan(signupConfig.planId));
        }
        if (!signupConfig.clientId || !signupConfig.planId) return res.status(503).json({ error:'PayPal signup is not configured.' });
        const normalizedPlanId = signupTier === "professional" ? signupConfig.internalPlanId : normalizeInternalSignupPlanId(plan_id);
        const signup_token = crypto.randomUUID();
        const acceptanceIp = req.ip || null;
        const acceptanceUserAgent = (req.get('user-agent') || '').slice(0, 512) || null;

        if (theme_id) {
            const theme = await query(
                `SELECT id FROM themes WHERE id = $1 AND NOT (name = ANY($2::text[]))`,
                [theme_id, retiredStarterNames]
            );
            if (!theme.rows.length) return res.status(400).json({ error:'Selected theme is invalid.' });
        }
        await query(
            `INSERT INTO pending_signups (
                signup_token, tenant_slug, tenant_name, admin_email, admin_password_hash,
                admin_owner_name, theme_id, plan_id, terms_version, terms_accepted_at,
                terms_acceptance_ip, terms_acceptance_user_agent, custom_domain_interest, signup_tier, paypal_checkout_plan_id, paypal_checkout_trial_days
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12, $13, $14, $15)`,
            [
                signup_token,
                null,
                normalizedTenantName,
                normalizedEmail,
                hash,
                normalizedOwnerName,
                theme_id || null,
                normalizedPlanId,
                terms_version,
                acceptanceIp,
                acceptanceUserAgent,
                req.body.custom_domain_interest === true || signupTier === "professional",
                signupTier, signupConfig.planId, signupConfig.trialDays
            ]
        );

        res.json({
            message: 'Pending signup created successfully. Pass this token as custom_id to PayPal checkout.',
            signup_token,
            paypal_client_id: signupConfig.clientId,
            paypal_plan_id: signupConfig.planId,
            trial_days: signupConfig.trialDays,
            monthly_price_usd: signupConfig.monthlyPriceUsd
        });
    } catch (e) {
        console.error('[Create Subscription Error]', e);
        if (e.code === '23505') { // Unique violation
            return res.status(400).json({ error: 'Tenant slug already exists.' });
        }
        res.status(500).json({ error: 'Internal server error.' });
    }
});

// ── Private signup link (billing outside PayPal) ─────────────────────────────
// GET  /api/v1/payments/private-invite/:token  → is this link valid, and for which email
// POST /api/v1/payments/private-signup         → create the account without PayPal
router.get('/private-invite/:token', paymentLimiter, (req, res) => {
    const { findInvite } = require('../../services/privateInvites');
    const invite = findInvite(req.params.token);
    res.set('Cache-Control', 'no-store');
    if (!invite) return res.status(404).json({ error: 'This private signup link is not valid. Please contact ICSS support.' });
    res.json({ valid: true, email: invite.email, plan: 'standard', trial_days: 7 });
});

router.post('/private-signup', paymentLimiter, async (req, res) => {
    try {
        const { findInvite } = require('../../services/privateInvites');
        const { transaction } = require('../../db/connection');
        const { invite: inviteToken, tenant_name, admin_password, admin_owner_name, theme_id, terms_accepted, terms_version } = req.body || {};
        const invite = findInvite(inviteToken);
        if (!invite) return res.status(404).json({ error: 'This private signup link is not valid. Please contact ICSS support.' });

        const email = String(req.body?.admin_email || '').trim().toLowerCase();
        if (email !== invite.email) return res.status(400).json({ error: 'This private link is for a different email address.' });
        const name = String(tenant_name || '').trim();
        const owner = String(admin_owner_name || '').trim();
        if (name.length < 2 || name.length > 120 || owner.length < 2 || owner.length > 120) return res.status(400).json({ error: 'Business and owner names must be between 2 and 120 characters.' });
        if (!admin_password || String(admin_password).length < 8 || String(admin_password).length > 128 || !/[A-Za-z]/.test(admin_password) || !/\d/.test(admin_password)) return res.status(400).json({ error: 'Password must be 8–128 characters and include a letter and number.' });
        if (terms_accepted !== true) return res.status(400).json({ error: 'You must accept the Terms & Conditions before creating an account.' });
        if (terms_version !== CURRENT_TERMS_VERSION) return res.status(400).json({ error: 'The Terms & Conditions version is invalid or outdated. Please refresh and try again.' });
        if (theme_id) {
            const theme = await query(`SELECT id FROM themes WHERE id = $1 AND NOT (name = ANY($2::text[]))`, [theme_id, retiredStarterNames]);
            if (!theme.rows.length) return res.status(400).json({ error: 'Selected theme is invalid.' });
        }

        const hash = await require('bcryptjs').hash(admin_password, 12);
        const result = await transaction(async (client) => {
            await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['private-signup:' + email]);
            const user = await client.query(`SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1`, [email]);
            if (user.rows.length) return { exists: true };
            const started = await client.query(
                `SELECT signup_token FROM pending_signups
                 WHERE lower(admin_email) = $1 AND billing_method = 'manual' AND status IN ('payment_verified','provisioning','provisioned')
                 ORDER BY created_at DESC LIMIT 1`, [email]);
            if (started.rows.length) return { signupToken: started.rows[0].signup_token, resumed: true };
            const signupToken = crypto.randomUUID();
            await client.query(
                `INSERT INTO pending_signups (
                    signup_token, tenant_slug, tenant_name, admin_email, admin_password_hash, admin_owner_name, theme_id, plan_id,
                    terms_version, terms_accepted_at, terms_acceptance_ip, terms_acceptance_user_agent, custom_domain_interest,
                    signup_tier, paypal_checkout_trial_days, status, payment_verified_at, billing_method, manual_payment_reference, expires_at
                 ) VALUES ($1, NULL, $2, $3, $4, $5, $6, 'starter', $7, NOW(), $8, $9, FALSE,
                           'standard', 7, 'payment_verified', NOW(), 'manual', 'Private signup link (billed outside PayPal)', NOW() + INTERVAL '7 days')`,
                [signupToken, name, email, hash, owner, theme_id || null, terms_version, req.ip || null, (req.get('user-agent') || '').slice(0, 512) || null]
            );
            return { signupToken };
        });
        if (result.exists) return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.', sign_in: true });

        await enqueueProvisioningJob(null, result.signupToken, 'private-signup:' + result.signupToken, { manual_billing: true, private_invite: true });
        if (!result.resumed) {
            const { logAudit } = require('../../services/audit');
            await logAudit({ tenantId: null, action: 'signup.private_link_used', entity: 'pending_signup', metadata: { email, business: name }, ipAddress: req.ip }).catch(() => {});
        }
        res.json({ success: true, signup_token: result.signupToken, status: 'payment_verified' });
    } catch (e) {
        console.error('[Private Signup Error]', e);
        res.status(500).json({ error: 'We could not start your account. Please try again or contact ICSS support.' });
    }
});

// POST /api/v1/payments/wipay/webhook — Server-Side Callback
router.post('/wipay/webhook', async (req, res) => {
    try {
        const { order_id, transaction_id, status, hash, total } = req.body;
        
        if (!order_id || !transaction_id) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const isNew = await checkIdempotency('wipay', transaction_id, req.body);
        if (!isNew) {
            console.log(`[WiPay Webhook] Duplicate transaction ${transaction_id} ignored.`);
            return res.json({ received: true, duplicate: true });
        }

        // order_id corresponds to booking_payments.id, NOT bookings.id
        const paymentRes = await query(
            `SELECT p.*, b.tenant_id FROM booking_payments p 
             JOIN bookings b ON b.id = p.booking_id 
             WHERE p.id = $1 AND p.status = 'pending'`,
            [order_id]
        );

        if (paymentRes.rows.length === 0) {
             return res.status(404).json({ error: 'Pending payment not found' });
        }
        const payment = paymentRes.rows[0];

        // Fetch tenant to get keys
        const tRes = await query(`SELECT * FROM tenants WHERE id = $1`, [payment.tenant_id]);
        const tenant = tRes.rows[0];
        const config = tenant.payment_settings || {};
        
        // Ensure we decrypt the merchant code if needed
        const { decrypt } = require('../../services/encryption');
        let merchantId = config.wipay_merchant_code;
        if (merchantId && merchantId.includes(':')) {
            merchantId = decrypt(merchantId);
        }

        // Hash verification would go here (similar to what verify transaction does)
        // For now, if status is approved/success, we confirm it.
        const { verifyTransaction } = require('../../services/wipay');
        
        try {
             // Perform an actual server-to-server check to verify authenticity.
             // (Note: WiPay does not offer signed cryptographic headers like PayPal. 
             // We authenticate by actively fetching the transaction status from WiPay's secure API.)
             const verification = await verifyTransaction(transaction_id, payment.id, tenant);
             
             const isPaid = ['success', 'approved'].includes((verification.status || '').toLowerCase());

             if (isPaid) {
                 await query(
                    `UPDATE booking_payments SET status = 'paid', external_reference = $1, gateway_response = $2 WHERE id = $3`,
                    [transaction_id, JSON.stringify(verification), payment.id]
                 );
                 
                 // Mark booking as confirmed
                 const bRes = await query(
                    `UPDATE bookings SET status = 'confirmed', updated_at = NOW() WHERE id = $1 RETURNING *`,
                    [payment.booking_id]
                 );
                 
                 const { sendBookingConfirmation } = require('../../services/email');
                 sendBookingConfirmation(bRes.rows[0], tenant).catch(console.error);
             }
        } catch (verifyErr) {
             console.error('[WiPay Webhook] Authenticity check failed:', verifyErr.message);
             return res.status(403).json({ error: 'Webhook authenticity verification failed.' });
        }

        res.json({ received: true });
    } catch (e) {
        console.error('[WiPay Webhook Error]', e);
        res.status(500).json({ error: 'Webhook processing failed.' });
    }
});

// POST /api/v1/payments/wipay/create
router.post('/wipay/create', paymentLimiter, async (req, res) => {
    const { sessionId, total, currency, returnPath } = req.body;
    const tenantId = req.tenant.id;

    if (!sessionId || !total) {
        return res.status(400).json({ error: 'sessionId and total are required.' });
    }

    try {
        await query(
            `UPDATE orders SET total_amount = $1, currency = $2 WHERE session_id = $3 AND tenant_id = $4`,
            [parseFloat(total), currency || 'JMD', sessionId, tenantId]
        );

        // Use tenant-specific WiPay credentials if configured, fall back to platform defaults
        const wipayAccount = req.tenant.branding?.wipay_account || process.env.WIPAY_ACCOUNT_NUMBER || '1234567890';
        const wipayEnv     = process.env.WIPAY_ENVIRONMENT || 'sandbox';
        const baseUrl      = process.env.PUBLIC_APP_URL || process.env.BASE_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
        const responseUrl  = returnPath
            ? `${baseUrl}/${returnPath}`
            : `${baseUrl}/`;

        res.json({
            actionUrl: 'https://jm.wipayfinancial.com/plugins/payments/request',
            params: {
                account_number: wipayAccount,
                country_code:   'JM',
                currency:       currency || 'JMD',
                environment:    wipayEnv,
                fee_structure:  'customer_pay',
                method:         'credit_card',
                order_id:       sessionId,
                origin:         req.tenant.name.replace(/\s+/g, '_'),
                response_url:   responseUrl,
                total:          parseFloat(total).toFixed(2)
            }
        });
    } catch (err) {
        console.error('[Payments/WiPay/Create]', err.message);
        res.status(500).json({ error: 'Failed to create payment session.' });
    }
});

// POST /api/v1/payments/wipay/verify
router.post('/wipay/verify', paymentLimiter, async (req, res) => {
    const { sessionId, txnId, hash } = req.body;
    const tenantId = req.tenant.id;

    if (!sessionId) return res.status(400).json({ error: 'sessionId is required.' });

    try {
        const orderResult = await query(
            `SELECT * FROM orders WHERE session_id = $1 AND tenant_id = $2`,
            [sessionId, tenantId]
        );
        if (orderResult.rows.length === 0) return res.status(404).json({ error: 'Order not found.' });

        const order    = orderResult.rows[0];
        const apiKey   = process.env.WIPAY_API_KEY;
        const total    = parseFloat(order.total_amount).toFixed(2);

        // ── Hash Verification ─────────────────────────────────────────────────
        let validHash = false;
        if (hash && apiKey && txnId) {
            const checks = [
                crypto.createHash('md5').update(txnId + total + apiKey).digest('hex'),
                crypto.createHash('md5').update(sessionId + txnId + apiKey).digest('hex'),
                crypto.createHash('md5').update(txnId + apiKey).digest('hex'),
                crypto.createHash('md5').update(sessionId + total + apiKey).digest('hex'),
            ];
            validHash = checks.includes(hash);
        } else if (!apiKey) {
            // In dev/sandbox mode with no API key, allow verification
            validHash = true;
            console.warn('[Payments] WIPAY_API_KEY not set — skipping hash check (dev mode).');
        }

        if (!validHash) {
            console.error(`[Payments] Hash mismatch for session ${sessionId}`);
            return res.status(403).json({ error: 'Payment verification failed: invalid transaction hash.' });
        }

        // Mark order as paid
        await query(
            `UPDATE orders SET status = 'paid', payment_ref = $1 WHERE id = $2`,
            [txnId || 'verified', order.id]
        );

        // Log payment record
        await query(
            `INSERT INTO payments (tenant_id, order_id, provider, transaction_id, amount, currency, status)
             VALUES ($1, $2, 'wipay', $3, $4, $5, 'paid')`,
            [tenantId, order.id, txnId || 'verified', order.total_amount, order.currency]
        );

        // Send order confirmation email with PDF invoice (async)
        try {
            const { sendOrderConfirmation } = require('../../services/email');
            const itemsResult = await query(
                `SELECT * FROM order_items WHERE order_id = $1`, [order.id]
            );
            sendOrderConfirmation(
                { ...order, status: 'paid', payment_ref: txnId },
                itemsResult.rows,
                req.tenant
            ).catch(console.error);
        } catch (emailErr) {
            console.error('[Payments] Email dispatch error:', emailErr.message);
        }

        res.json({ success: true, orderId: order.id });

    } catch (err) {
        console.error('[Payments/WiPay/Verify]', err.message);
        res.status(500).json({ error: 'Payment verification error.' });
    }
});

// POST /api/v1/payments/deposit/create — Design deposit (fixed amount)
router.post('/deposit/create', paymentLimiter, async (req, res) => {
    const { customerName, customerEmail, customerPhone, designData } = req.body;
    const tenantId = req.tenant.id;

    if (!customerName || !customerEmail) {
        return res.status(400).json({ error: 'customerName and customerEmail are required.' });
    }

    const depositId = `dep_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const amount    = 30000; // J$30,000 — configurable via tenant settings in future
    const currency  = 'JMD';

    try {
        await query(
            `INSERT INTO deposit_sessions (tenant_id, deposit_id, customer_name, customer_email, customer_phone, design_data, amount, currency)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [tenantId, depositId, customerName, customerEmail, customerPhone || '', JSON.stringify(designData || {}), amount, currency]
        );

        const wipayAccount = req.tenant.branding?.wipay_account || process.env.WIPAY_ACCOUNT_NUMBER || '1234567890';
        const baseUrl      = process.env.PUBLIC_APP_URL || process.env.BASE_URL || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;

        res.json({
            depositId,
            actionUrl: 'https://jm.wipayfinancial.com/plugins/payments/request',
            params: {
                account_number: wipayAccount,
                country_code:   'JM',
                currency,
                environment:    process.env.WIPAY_ENVIRONMENT || 'sandbox',
                fee_structure:  'customer_pay',
                method:         'credit_card',
                order_id:       depositId,
                origin:         `${req.tenant.name.replace(/\s+/g, '_')}_Deposit`,
                response_url:   `${baseUrl}/`,
                total:          parseFloat(amount).toFixed(2)
            }
        });
    } catch (err) {
        console.error('[Payments/Deposit/Create]', err.message);
        res.status(500).json({ error: 'Failed to create deposit session.' });
    }
});

// POST /api/v1/payments/deposit/verify
router.post('/deposit/verify', paymentLimiter, async (req, res) => {
    const { depositId, transactionId, hash } = req.body;
    const tenantId = req.tenant.id;

    if (!depositId) return res.status(400).json({ error: 'depositId is required.' });

    try {
        const result = await query(
            `SELECT * FROM deposit_sessions WHERE deposit_id = $1 AND tenant_id = $2`,
            [depositId, tenantId]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Deposit session not found.' });

        const session = result.rows[0];
        if (session.status === 'paid') return res.json({ success: true, alreadyPaid: true });

        // Hash check
        const apiKey = process.env.WIPAY_API_KEY;
        let validHash = false;
        if (hash && apiKey && transactionId) {
            const total  = parseFloat(session.amount).toFixed(2);
            const checks = [
                crypto.createHash('md5').update(transactionId + total + apiKey).digest('hex'),
                crypto.createHash('md5').update(depositId + transactionId + apiKey).digest('hex'),
                crypto.createHash('md5').update(transactionId + apiKey).digest('hex'),
            ];
            validHash = checks.includes(hash);
        } else if (!apiKey) {
            validHash = true;
        }

        if (!validHash) {
            return res.status(403).json({ error: 'Deposit verification failed: invalid hash.' });
        }

        await query(
            `UPDATE deposit_sessions SET status = 'paid', payment_ref = $1 WHERE deposit_id = $2`,
            [transactionId || 'verified', depositId]
        );

        res.json({ success: true });
    } catch (err) {
        console.error('[Payments/Deposit/Verify]', err.message);
        res.status(500).json({ error: 'Deposit verification error.' });
    }
});



router._test = { trustedCertUrl, fetchCert };
module.exports = router;
