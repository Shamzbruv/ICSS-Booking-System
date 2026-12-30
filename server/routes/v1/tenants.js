/**
 * Tenant Provisioning Routes — /api/v1/tenants
 * Create and manage tenant accounts.
 * Protected by a platform admin key (ICSS internal use).
 */

const { normalizeCurrency } = require('../../services/partyPricing');
const express = require('express');
const router  = express.Router();
const bcrypt  = require('bcryptjs');
const { query, transaction }  = require('../../db/connection');
const { retiredStarterNames } = require('../../db/careerStarters');
const { signToken, authenticate, requireRole, requireTenantOwnership } = require('../../middleware/auth');
const { invalidateTenantCache } = require('../../middleware/tenantResolver');
const { seedStarterServices } = require('../../services/provisioning');
const { themeKeyForName } = require('../../services/siteConfig');
const { normalizeEmail, getTenantReplySettings } = require('../../services/tenantReplyEmail');

const RESERVED_SLUGS = new Set([
    'admin', 'api', 'login', 'signup', 'dashboard', 'settings', 'www', 'app',
    'auth', 'billing', 'support', 'help', 'docs', 'blog', 'static', 'assets',
    'demo', 'media', 'playground', 'platform', 'onboarding', 'themes', 'editor', 'manage',
    'provisioning', 'custom-theme', 'forgot-password', 'reset-password', 'template', 'consultation', 'industries'
]);

// Platform admin key or JWT middleware
function platformAdminOnly(req, res, next) {
    // 1. Try JWT
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7);
        try {
            const jwt = require('jsonwebtoken');
            const JWT_SECRET = process.env.JWT_SECRET || 'dev_secret_change_in_production';
            const decoded = jwt.verify(token, JWT_SECRET);
            if (['platform_owner', 'super_admin', 'developer_admin'].includes(decoded.role)) {
                req.user = decoded;
                return next();
            }
        } catch (e) {}
    }

    // 2. Fallback to API Key
    const key = req.headers['x-platform-admin-key'];
    const configuredKey = String(process.env.PLATFORM_ADMIN_KEY || '');
    if (configuredKey && key === configuredKey) {
        return next();
    }
    return res.status(403).json({ error: 'Platform admin access required.' });
}

// POST /api/v1/tenants — Provision a new tenant + admin user
router.post('/', platformAdminOnly, async (req, res) => {
    const {
        slug, name, plan = 'starter',
        adminEmail, adminPassword, adminName,
        branding = {}
    } = req.body;

    if (!slug || !name || !adminEmail || !adminPassword) {
        return res.status(400).json({ error: 'slug, name, adminEmail, and adminPassword are required.' });
    }

    const slugRegex = /^[a-z0-9-]{2,50}$/;
    if (!slugRegex.test(slug)) {
        return res.status(400).json({ error: 'Slug must be 2-50 lowercase alphanumeric characters or hyphens.' });
    }

    try {
        // Check plan exists
        const planResult = await query(`SELECT id FROM plans WHERE id = $1`, [plan]);
        if (planResult.rows.length === 0) {
            return res.status(400).json({ error: `Plan "${plan}" does not exist. Valid: starter, pro, enterprise.` });
        }

        // Create tenant
        const tenantResult = await query(
            `INSERT INTO tenants (slug, name, plan_id, branding)
             VALUES ($1, $2, $3, $4) RETURNING *`,
            [slug, name, plan, JSON.stringify(branding)]
        );
        const tenant = tenantResult.rows[0];

        // Create tenant admin user
        const passwordHash = await bcrypt.hash(adminPassword, 12);
        const userResult = await query(
            `INSERT INTO users (tenant_id, email, password_hash, name, role)
             VALUES ($1, $2, $3, $4, 'tenant_admin') RETURNING id, email, name, role`,
            [tenant.id, adminEmail.toLowerCase().trim(), passwordHash, adminName || adminEmail]
        );
        const adminUser = userResult.rows[0];

        // Seed a default "General Appointment" service
        await query(
            `INSERT INTO services (tenant_id, name, description, duration_minutes, price, currency)
             VALUES ($1, 'General Appointment', 'Standard booking slot', 30, 0, 'JMD')`,
            [tenant.id]
        );

        res.status(201).json({
            success: true,
            tenant: {
                id:   tenant.id,
                slug: tenant.slug,
                name: tenant.name,
                plan: tenant.plan_id
            },
            admin: adminUser,
            message: `Tenant "${slug}" provisioned. Admin login: ${adminEmail}`
        });

    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: `Tenant slug "${slug}" is already taken.` });
        }
        console.error('[Tenants/Create]', err.message);
        res.status(500).json({ error: 'Failed to provision tenant.' });
    }
});

// GET /api/v1/tenants — List all tenants (platform admin only)
router.get('/', platformAdminOnly, async (req, res) => {
    try {
        const result = await query(
            `SELECT t.id, t.slug, t.name, t.plan_id, t.active, t.created_at,
                    COUNT(DISTINCT b.id) AS total_bookings,
                    COUNT(DISTINCT u.id) AS total_users
             FROM tenants t
             LEFT JOIN bookings b ON b.tenant_id = t.id
             LEFT JOIN users u ON u.tenant_id = t.id
             GROUP BY t.id
             ORDER BY t.created_at DESC`
        );
        res.json({ tenants: result.rows });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list tenants.' });
    }
});

// GET /api/v1/tenants/:slug — Get single tenant details
router.get('/:slug', platformAdminOnly, async (req, res) => {
    try {
        const result = await query(
            `SELECT t.*, p.name AS plan_name, p.price_monthly, p.features AS plan_features, p.limits AS plan_limits
             FROM tenants t
             LEFT JOIN plans p ON p.id = t.plan_id
             WHERE t.slug = $1`,
            [req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        res.json({ tenant: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch tenant.' });
    }
});

// PATCH /api/v1/tenants/:slug/plan — Upgrade/downgrade tenant plan
router.patch('/:slug/plan', platformAdminOnly, async (req, res) => {
    const { plan } = req.body;
    try {
        const planResult = await query(`SELECT id FROM plans WHERE id = $1`, [plan]);
        if (planResult.rows.length === 0) return res.status(400).json({ error: 'Invalid plan.' });

        const result = await query(
            `UPDATE tenants SET plan_id = $1 WHERE slug = $2 RETURNING id, slug, plan_id`,
            [plan, req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });

        // Bust cache so new plan takes effect immediately
        invalidateTenantCache(req.params.slug);

        res.json({ success: true, tenant: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update tenant plan.' });
    }
});

// PATCH /api/v1/tenants/:slug/active — Suspend/activate tenant
router.patch('/:slug/active', platformAdminOnly, async (req, res) => {
    const { active } = req.body;
    try {
        const result = await query(
            `UPDATE tenants SET active = $1 WHERE slug = $2 RETURNING id, slug, active`,
            [Boolean(active), req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        invalidateTenantCache(req.params.slug);
        res.json({ success: true, tenant: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update tenant status.' });
    }
});

// GET /api/v1/tenants/:slug/theme — Get the tenant's active industry theme
// (and whether this account is flagged as the testing account — the customizer
// only surfaces the "apply any theme" Theme Library for that account).
router.get('/:slug/theme', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const { rows: [tenant] } = await query(
        `SELECT t.theme_id, t.is_test_account, th.name AS theme_name,
                (t.site_draft IS NOT NULL OR t.site_config IS NOT NULL) AS has_saved_design,
                (t.site_previous_template IS NOT NULL) AS can_restore_design
         FROM tenants t LEFT JOIN themes th ON th.id = t.theme_id WHERE t.id = $1`,
        [req.tenant.id]
    );
    if (!tenant) return res.status(404).json({ error: 'Tenant not found.' });
    res.set('Cache-Control', 'no-store').json({
        theme_id: tenant.theme_id,
        theme_key: themeKeyForName(tenant.theme_name),
        is_test_account: Boolean(tenant.is_test_account),
        has_saved_design: tenant.has_saved_design,
        can_restore_design: tenant.can_restore_design
    });
});

// POST /api/v1/tenants/:slug/theme — Switch the tenant's active theme
// The frontend can query the theme's configurations for 'preview' before calling this to activate.
router.post('/:slug/theme', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const { theme_id, seed_services, apply_layout, restore_previous } = req.body;
    const replaceLayout = apply_layout === true || restore_previous === true;
    try {
        const result = await transaction(async client => {
            const { rows: [current] } = await client.query(
                `SELECT id, theme_id, is_test_account, site_previous_template, site_draft IS NOT NULL OR site_config IS NOT NULL AS has_saved_design
                 FROM tenants WHERE id=$1 FOR UPDATE`, [req.tenant.id]);
            if (!current) return { status:404, error:'Tenant not found.' };
            if (replaceLayout && !current.is_test_account) {
                return { status:403, error:'Live template switching is available on the testing account.' };
            }
            const previous = current.site_previous_template;
            if (restore_previous && !previous) return { status:409, error:'There is no previous design to restore.' };
            const selectedId = restore_previous ? previous.theme_id : theme_id;
            const { rows: [theme] } = await client.query(
                `SELECT id, name FROM themes WHERE id=$1 AND ($4 OR id=$2 OR NOT (name=ANY($3::text[])))`,
                [selectedId, current.theme_id, retiredStarterNames, restore_previous === true]);
            if (!theme && !(restore_previous && !selectedId)) return { status:400, error:'Invalid theme.' };

            const newDesign = restore_previous ? previous : null;
            const changeLayout = current.is_test_account && (
                restore_previous || selectedId !== current.theme_id || (apply_layout === true && current.has_saved_design)
            );
            const { rows: [tenant] } = changeLayout
                ? await client.query(`
                    UPDATE tenants SET theme_id=$2, site_draft=$3, site_config=$4, site_published_at=$5,
                        site_previous_template=jsonb_build_object('theme_id',theme_id,'site_draft',site_draft,
                            'site_config',site_config,'site_published_at',site_published_at),
                        site_template_revision=site_template_revision + 1, updated_at=NOW()
                    WHERE id=$1 RETURNING id,slug,theme_id`,
                    [current.id,selectedId,newDesign?.site_draft,newDesign?.site_config,newDesign?.site_published_at])
                : await client.query('UPDATE tenants SET theme_id=$2 WHERE id=$1 RETURNING id,slug,theme_id',
                    [current.id,selectedId]);
            return { tenant, theme_key:themeKeyForName(theme?.name) };
        });
        if (result.error) return res.status(result.status).json({ error:result.error });
        invalidateTenantCache(result.tenant.slug);
        if (seed_services && !restore_previous) {
            await seedStarterServices(result.tenant.id, result.tenant.theme_id);
        }
        res.json({ success:true, ...result, message:restore_previous ? 'Previous design restored.' : 'Theme applied successfully.' });
    } catch (err) {
        console.error('[Tenants/Theme]', err.message);
        res.status(500).json({ error: 'Failed to update tenant theme.' });
    }
});

// PATCH /api/v1/tenants/:slug/slug — Update tenant slug (editable later)
router.patch('/:slug/slug', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const { new_slug } = req.body;
    if (!new_slug) return res.status(400).json({ error: 'new_slug is required.' });

    const slugRegex = /^[a-z0-9-]{2,50}$/;
    if (!slugRegex.test(new_slug)) {
        return res.status(400).json({ error: 'Slug must be 2-50 lowercase alphanumeric characters or hyphens.' });
    }
    
    if (RESERVED_SLUGS.has(new_slug)) {
        return res.status(400).json({ error: 'This booking link is reserved and cannot be used.' });
    }

    try {
        const result = await transaction(async client => {
            await client.query(`SELECT id FROM tenants WHERE id=$1 FOR UPDATE`, [req.tenant.id]);
            await client.query(`INSERT INTO tenant_slug_history (tenant_id, old_slug) VALUES ($1, $2)`, [req.tenant.id, req.params.slug]);
            return client.query(`UPDATE tenants SET slug=$1 WHERE id=$2 AND slug=$3 RETURNING id,slug`, [new_slug, req.tenant.id, req.params.slug]);
        });
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });

        invalidateTenantCache(req.params.slug); // invalidate old
        
        res.json({ success: true, tenant: result.rows[0], message: 'Booking link updated successfully.' });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: `The booking link "${new_slug}" is already taken.` });
        }
        console.error('[Tenants/Slug Update]', err.message);
        res.status(500).json({ error: 'Failed to update booking link.' });
    }
});

// GET /api/v1/tenants/:slug/layout — Get the current grid layout
router.get('/:slug/layout', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const result = await query(`SELECT layout FROM tenants WHERE slug = $1`, [req.params.slug]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        res.json({ layout: result.rows[0].layout });
    } catch (err) {
        console.error('[Tenants/Layout Load]', err.message);
        res.status(500).json({ error: 'Failed to load layout.' });
    }
});

// PATCH /api/v1/tenants/:slug/layout — Save the grid layout
router.patch('/:slug/layout', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const { layout } = req.body;
    if (!layout) return res.status(400).json({ error: 'layout array is required.' });
    
    try {
        const result = await query(
            `UPDATE tenants SET layout = $1 WHERE slug = $2 RETURNING id`,
            [JSON.stringify(layout), req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        res.json({ success: true, message: 'Layout saved successfully.' });
    } catch (err) {
        console.error('[Tenants/Layout Save]', err.message);
        res.status(500).json({ error: 'Failed to save layout.' });
    }
});

// Admin dashboard color themes. Kept in sync with ADMIN_THEMES in admin/js/admin.js.
const ADMIN_THEMES = new Set(['light', 'dark', 'midnight', 'ocean']);

// GET /api/v1/tenants/:slug/admin-theme — Get the tenant's admin dashboard theme
// (and whether this account is allowed to change it — testing accounts only).
router.get('/:slug/admin-theme', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    res.json({
        admin_theme: req.tenant.admin_theme || 'light',
        is_test_account: Boolean(req.tenant.is_test_account)
    });
});

// PATCH /api/v1/tenants/:slug/admin-theme — Switch the admin dashboard theme.
// Restricted to the internal testing account; every other tenant stays on the default look.
router.patch('/:slug/admin-theme', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    if (!req.tenant.is_test_account) {
        return res.status(403).json({ error: 'Theme switching is only available on the testing account.' });
    }

    const { theme } = req.body;
    if (!ADMIN_THEMES.has(theme)) {
        return res.status(400).json({ error: `Theme must be one of: ${[...ADMIN_THEMES].join(', ')}.` });
    }

    try {
        await query(`UPDATE tenants SET admin_theme = $1 WHERE slug = $2`, [theme, req.params.slug]);
        invalidateTenantCache(req.params.slug);
        res.json({ success: true, admin_theme: theme });
    } catch (err) {
        console.error('[Tenants/Admin Theme]', err.message);
        res.status(500).json({ error: 'Failed to save admin theme.' });
    }
});

const { encrypt, maskSecret } = require('../../services/encryption');
const { PAYMENT_MODES, normalizeGatewaySettings, normalizeCheckoutMethods, gatewayCatalog: buildGatewayCatalog } = require('../../services/paymentGateways');

// GET /api/v1/tenants/:slug/payment-settings
router.get('/:slug/payment-settings', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    
    try {
        const result = await query(
            `SELECT default_payment_mode, wipay_enabled, manual_payment_enabled, 
                    hold_timeout_minutes, bank_transfer_instructions, payment_settings, business_hours,
                    after_hours_requests_enabled, after_hours_fee, after_hours_fee_currency, paypal_payments_enabled, paypal_payment_link
             FROM tenants WHERE slug = $1`, 
            [req.params.slug]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        
        const data = result.rows[0];
        let maskedSettings = {};
        
        if (data.payment_settings) {
            // Mask secrets
            maskedSettings = { ...data.payment_settings };
            if (maskedSettings.wipay_merchant_code) {
                maskedSettings.wipay_merchant_code = maskSecret('MASKED_SECRET', 0) + ' (Set)'; 
                // We don't want to expose length or partials of raw encrypted hashes, 
                // but just indicating it exists is safe.
            }
        }
        
        const gatewayCatalog = buildGatewayCatalog();
        res.json({ settings: { ...data, payment_settings: maskedSettings }, gateway_catalog: gatewayCatalog });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch settings.' });
    }
});

// PATCH /api/v1/tenants/:slug/payment-settings — Save the payment configuration
router.patch('/:slug/payment-settings', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const { 
        default_payment_mode, wipay_enabled, manual_payment_enabled, 
        hold_timeout_minutes, bank_transfer_instructions, payment_settings, business_hours,
        after_hours_requests_enabled, after_hours_fee, after_hours_fee_currency, paypal_payments_enabled, paypal_payment_link
    } = req.body;
    
    try {
        // Fetch existing settings to preserve unmodified secrets if they come back masked
        const currentRes = await query(`SELECT payment_settings FROM tenants WHERE slug = $1`, [req.params.slug]);
        let existingSettings = currentRes.rows[0]?.payment_settings || {};
        
        let newSettings = { ...existingSettings };

        if (default_payment_mode !== undefined && default_payment_mode !== null && !PAYMENT_MODES.includes(default_payment_mode)) {
            return res.status(400).json({ error: `Default payment mode must be one of: ${PAYMENT_MODES.join(', ')}.` });
        }

        let feeCurrency = null;
        if (after_hours_fee_currency) {
            try { feeCurrency = normalizeCurrency(after_hours_fee_currency); } catch { return res.status(400).json({ error: 'Choose JMD or USD for the after-hours cost.' }); }
        }
        if (payment_settings && payment_settings.gateways) {
            try {
                newSettings.gateways = normalizeGatewaySettings(payment_settings.gateways, existingSettings.gateways || {});
            } catch (validationError) {
                return res.status(400).json({ error: validationError.message });
            }
        }
        if (payment_settings && payment_settings.checkout_methods !== undefined) {
            // The methods customers may choose from on services that use the business default.
            newSettings.checkout_methods = normalizeCheckoutMethods(payment_settings.checkout_methods);
        }
        if (payment_settings && payment_settings.provider) {
            newSettings.provider = String(payment_settings.provider).slice(0, 40);
        }
        
        if (payment_settings) {
            if (payment_settings.wipay_merchant_code && !payment_settings.wipay_merchant_code.includes('(Set)')) {
                newSettings.wipay_merchant_code = encrypt(payment_settings.wipay_merchant_code);
            }
            if (payment_settings.wipay_account_id) {
                newSettings.wipay_account_id = payment_settings.wipay_account_id; // Usually public/non-secret, but can encrypt if needed
            }
        }

        let normalizedPayPalLink = null;
        if (paypal_payment_link !== undefined) {
            normalizedPayPalLink = String(paypal_payment_link || '').trim().replace(/\/$/, '');
            if (normalizedPayPalLink && !/^https:\/\/(www\.)?paypal\.me\/[A-Za-z0-9._-]+$/i.test(normalizedPayPalLink)) {
                return res.status(400).json({ error: 'Enter a valid PayPal.Me link, for example https://paypal.me/YourName.' });
            }
        }

        const result = await query(
            `UPDATE tenants 
             SET default_payment_mode = COALESCE($1, default_payment_mode),
                 wipay_enabled = COALESCE($2, wipay_enabled),
                 manual_payment_enabled = COALESCE($3, manual_payment_enabled),
                 hold_timeout_minutes = COALESCE($4, hold_timeout_minutes),
                 bank_transfer_instructions = COALESCE($5, bank_transfer_instructions),
                 payment_settings = $6,
                 business_hours = COALESCE($7, business_hours),
                 after_hours_requests_enabled = COALESCE($8, after_hours_requests_enabled),
                 after_hours_fee = COALESCE($9, after_hours_fee),
                 paypal_payments_enabled = COALESCE($10, paypal_payments_enabled),
                 paypal_payment_link = COALESCE($11, paypal_payment_link),
                 after_hours_fee_currency = COALESCE($13, after_hours_fee_currency),
                 updated_at = NOW()
             WHERE slug = $12 RETURNING id`,
            [
                default_payment_mode, 
                false,
                manual_payment_enabled !== undefined ? Boolean(manual_payment_enabled) : null,
                hold_timeout_minutes ? parseInt(hold_timeout_minutes) : null,
                bank_transfer_instructions,
                JSON.stringify(newSettings),
                business_hours ? JSON.stringify(business_hours) : null,
                after_hours_requests_enabled !== undefined ? Boolean(after_hours_requests_enabled) : null,
                after_hours_fee !== undefined && after_hours_fee !== null && after_hours_fee !== '' ? Math.max(0, Number(after_hours_fee)) : null,
                paypal_payments_enabled !== undefined ? Boolean(paypal_payments_enabled) : null,
                normalizedPayPalLink,
                req.params.slug,
                feeCurrency
            ]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        invalidateTenantCache(req.params.slug);
        res.json({ success: true, message: 'Payment settings saved successfully.' });
    } catch (err) {
        console.error('[Tenants/Payment Settings]', err.message);
        res.status(500).json({ error: 'Failed to save payment settings.' });
    }
});

const tenantEmailAccess = [authenticate, requireTenantOwnership('tenant_admin')];

router.get('/:slug/email-replies', ...tenantEmailAccess, async (req,res) => {
    res.set('Cache-Control','private, no-store').json(await getTenantReplySettings(query, req.tenant.id));
});

router.patch('/:slug/email-replies', ...tenantEmailAccess, async (req,res) => {
    const input = typeof req.body?.email === 'string' ? req.body.email.trim() : null;
    const address = normalizeEmail(input);
    if (input === null || (input && !address)) return res.status(400).json({ error:'Enter a valid email address or leave it blank.' });
    await query('UPDATE tenants SET email_reply_to=$1 WHERE id=$2', [address || null,req.tenant.id]);
    res.set('Cache-Control','private, no-store').json(await getTenantReplySettings(query, req.tenant.id));
});

// PATCH /api/v1/tenants/:slug/branding — Save booking-page branding (logo, tagline, etc.)
router.patch('/:slug/branding', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const {
        logoUrl,
        bookingTagline,
        location,
        accentColor,
        primaryColor,
        badge1,
        badge2,
        timezone,
        stylists,
        bookingFooterNote,
        serviceSectionImageUrl,
        customPalette,
    } = req.body;

    const safeUrl = value => {
        if (value === undefined || value === null || value === '') return value;
        if (/^\/media\/[0-9a-f-]{36}$/i.test(value) || /^data:image\//i.test(value)) return value;
        try {
            const parsed = new URL(String(value));
            return ['https:','http:'].includes(parsed.protocol) ? parsed.toString() : null;
        } catch { return null; }
    };
    let normalizedLogoUrl = safeUrl(logoUrl);
    let normalizedServiceImageUrl = safeUrl(serviceSectionImageUrl);
    if (logoUrl && !normalizedLogoUrl) return res.status(400).json({ error: 'Logo URL must use http or https.' });
    if (serviceSectionImageUrl && !normalizedServiceImageUrl) return res.status(400).json({ error: 'Service image URL must use http or https.' });
    if (timezone !== undefined) {
        try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(); }
        catch { return res.status(400).json({ error: 'Timezone must be a valid IANA timezone, such as America/Jamaica.' }); }
    }

    try {
        const { prepareSiteConfig } = require('../../services/siteMedia');
        const media = await prepareSiteConfig({
            brand: { logoUrl: normalizedLogoUrl },
            booking: { serviceSectionImageUrl: normalizedServiceImageUrl }
        }, req.tenant.id);
        normalizedLogoUrl = media.brand?.logoUrl;
        normalizedServiceImageUrl = media.booking?.serviceSectionImageUrl;
    } catch (err) { return res.status(400).json({ error: err.message }); }

    try {
        // Fetch existing branding to deep-merge
        const cur = await query(`SELECT branding FROM tenants WHERE slug = $1`, [req.params.slug]);
        if (cur.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        const existing = cur.rows[0].branding || {};

        const merged = {
            ...existing,
            ...(logoUrl        !== undefined && { logoUrl: normalizedLogoUrl }),
            ...(bookingTagline !== undefined && { bookingTagline }),
            ...(location       !== undefined && { location }),
            ...(accentColor    !== undefined && { accentColor }),
            ...(primaryColor   !== undefined && { primaryColor }),
            ...(badge1         !== undefined && { badge1 }),
            ...(badge2         !== undefined && { badge2 }),
            ...(timezone       !== undefined && { timezone }),
            ...(Array.isArray(stylists)       && { stylists }),
            ...(bookingFooterNote !== undefined && { bookingFooterNote }),
            ...(serviceSectionImageUrl !== undefined && { serviceSectionImageUrl: normalizedServiceImageUrl }),
            ...(customPalette && typeof customPalette === 'object' && { customPalette }),
        };

        await query(
            `UPDATE tenants SET branding = $1 WHERE slug = $2`,
            [JSON.stringify(merged), req.params.slug]
        );

        invalidateTenantCache(req.params.slug);
        res.json({ success: true, branding: merged });
    } catch (err) {
        console.error('[Tenants/Branding]', err.message);
        res.status(500).json({ error: 'Failed to save branding.' });
    }
});

// ── Website Builder ───────────────────────────────────────────────────────────
// The builder autosaves to `site_draft`; customers only ever see `site_config`.
const { prepareSiteConfig } = require('../../services/siteMedia');
const { storeMedia, listMedia, deleteMedia, MAX_UPLOAD_BYTES } = require('../../services/media');

function siteState(row) {
    const draft = row.site_draft || null;
    const published = row.site_config || null;
    return {
        draft,
        published,
        published_at: row.site_published_at || null,
        template_revision: row.site_template_revision || 0,
        has_unpublished_changes: Boolean(draft) && JSON.stringify(draft) !== JSON.stringify(published)
    };
}

// GET /api/v1/tenants/:slug/site — Draft + published website documents
router.get('/:slug/site', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const result = await query(`SELECT site_draft, site_config, site_published_at, site_template_revision FROM tenants WHERE id = $1`, [req.tenant.id]);
        if (result.rows.length === 0) return res.status(404).json({ error: 'Tenant not found.' });
        res.set('Cache-Control', 'no-store').json(siteState(result.rows[0]));
    } catch (err) {
        console.error('[Tenants/Site Load]', err.message);
        res.status(500).json({ error: 'Failed to load website settings.' });
    }
});

// PUT /api/v1/tenants/:slug/site/draft — Autosave the work-in-progress website
router.put('/:slug/site/draft', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    let site;
    try { site = await prepareSiteConfig(req.body?.site, req.tenant.id); }
    catch (err) { return res.status(400).json({ error: err.message }); }
    try {
        const result = await query(
            `UPDATE tenants SET site_draft = $1, updated_at = NOW() WHERE id = $2 AND ($3::integer IS NULL OR site_template_revision=$3)
             RETURNING site_draft, site_config, site_published_at, site_template_revision`,
            [JSON.stringify(site), req.tenant.id, req.body?.template_revision ?? null]
        );
        if (!result.rows.length) return res.status(409).json({ error:'The website template changed. Reload the builder before saving.' });
        invalidateTenantCache(req.tenant.slug);
        res.json({ success: true, ...siteState(result.rows[0]) });
    } catch (err) {
        console.error('[Tenants/Site Draft]', err.message);
        res.status(500).json({ error: 'Failed to save your draft.' });
    }
});

// POST /api/v1/tenants/:slug/site/publish — Make the draft live
router.post('/:slug/site/publish', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        let site = null;
        if (req.body?.site) {
            try { site = await prepareSiteConfig(req.body.site, req.tenant.id); }
            catch (err) { return res.status(400).json({ error: err.message }); }
        } else {
            const current = await query(`SELECT site_draft FROM tenants WHERE id = $1`, [req.tenant.id]);
            site = current.rows[0]?.site_draft;
            if (!site) return res.status(400).json({ error: 'There are no changes to publish yet.' });
        }
        const result = await query(
            `UPDATE tenants SET site_config = $1, site_draft = $1, site_published_at = NOW(), updated_at = NOW()
             WHERE id = $2 AND ($3::integer IS NULL OR site_template_revision=$3)
             RETURNING site_draft, site_config, site_published_at, site_template_revision`,
            [JSON.stringify(site), req.tenant.id, req.body?.template_revision ?? null]
        );
        if (!result.rows.length) return res.status(409).json({ error:'The website template changed. Reload the builder before publishing.' });
        invalidateTenantCache(req.tenant.slug);
        res.json({ success: true, message: 'Your website is live.', ...siteState(result.rows[0]) });
    } catch (err) {
        console.error('[Tenants/Site Publish]', err.message);
        res.status(500).json({ error: 'Failed to publish your website.' });
    }
});

// DELETE /api/v1/tenants/:slug/site/draft — Throw away unpublished changes
router.delete('/:slug/site/draft', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const result = await query(
            `UPDATE tenants SET site_draft = NULL, updated_at = NOW() WHERE id = $1 AND ($2::integer IS NULL OR site_template_revision=$2)
             RETURNING site_draft, site_config, site_published_at, site_template_revision`,
            [req.tenant.id, req.body?.template_revision ?? null]
        );
        if (!result.rows.length) return res.status(409).json({ error:'The website template changed. Reload the builder before discarding edits.' });
        invalidateTenantCache(req.tenant.slug);
        res.json({ success: true, ...siteState(result.rows[0]) });
    } catch (err) {
        console.error('[Tenants/Site Discard]', err.message);
        res.status(500).json({ error: 'Failed to discard the draft.' });
    }
});

// ── Custom-designed home page ("Your website" editor) ─────────────────────────
// Businesses with a hand-built home page (services/customSites.js) edit its wording and photos here.
const customSites = require('../../services/customSites');

function customSiteState(row) {
    const published = row.custom_site_content || {};
    const draft = row.custom_site_draft || null;
    return {
        key: row.custom_site_key,
        sections: customSites.editorSchema(row.custom_site_key, row),
        published,
        draft,
        has_unpublished_changes: Boolean(draft) && JSON.stringify(draft) !== JSON.stringify(published)
    };
}

async function loadCustomSiteRow(tenantId) {
    const { rows } = await query(
        `SELECT to_jsonb(tenants)->>'custom_site_key' AS custom_site_key, site_config, branding,
                to_jsonb(tenants)->'custom_site_content' AS custom_site_content, to_jsonb(tenants)->'custom_site_draft' AS custom_site_draft
         FROM tenants WHERE id = $1`, [tenantId]);
    const row = rows[0];
    return row && customSites.getCustomSite(row.custom_site_key) ? row : null;
}

async function cleanCustomContent(row, values, tenantId) {
    return customSites.normalizeCustomContent(row.custom_site_key, values, {
        tenant: row,
        ownsMedia: async (ids) => {
            const { rows } = await query(`SELECT id FROM tenant_media WHERE tenant_id = $1 AND kind = 'image' AND id = ANY($2::uuid[])`, [tenantId, ids]);
            return new Set(rows.map((r) => String(r.id).toLowerCase()));
        }
    });
}

router.get('/:slug/custom-site', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const row = await loadCustomSiteRow(req.tenant.id);
        if (!row) return res.status(404).json({ error: 'This business uses the template website.' });
        res.set('Cache-Control', 'no-store').json(customSiteState(row));
    } catch (err) {
        console.error('[Tenants/Custom Site Load]', err.message);
        res.status(500).json({ error: 'Failed to load your website.' });
    }
});

router.put('/:slug/custom-site/draft', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const row = await loadCustomSiteRow(req.tenant.id);
        if (!row) return res.status(404).json({ error: 'This business uses the template website.' });
        const values = await cleanCustomContent(row, req.body?.values, req.tenant.id);
        await query(`UPDATE tenants SET custom_site_draft = $1, updated_at = NOW() WHERE id = $2`, [JSON.stringify(values), req.tenant.id]);
        res.json({ success: true, ...customSiteState({ ...row, custom_site_draft: values }) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Tenants/Custom Site Draft]', err.message);
        res.status(500).json({ error: 'Failed to save your draft.' });
    }
});

router.post('/:slug/custom-site/publish', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const row = await loadCustomSiteRow(req.tenant.id);
        if (!row) return res.status(404).json({ error: 'This business uses the template website.' });
        const values = await cleanCustomContent(row, req.body?.values ?? row.custom_site_draft ?? {}, req.tenant.id);
        // The logo is the business's own logo (booking page, Google, emails and the browser-tab icon), not page wording.
        const logo = values['brand.logo'];
        delete values['brand.logo'];
        await query(
            `UPDATE tenants SET custom_site_content = $1, custom_site_draft = NULL, updated_at = NOW(),
                    site_config = CASE WHEN $3::text IS NULL THEN site_config
                        ELSE jsonb_set(COALESCE(site_config, '{}'::jsonb), '{brand}', COALESCE(site_config->'brand', '{}'::jsonb) || jsonb_build_object('logoUrl', $3::text)) END,
                    site_draft = CASE WHEN $3::text IS NULL OR site_draft IS NULL THEN site_draft
                        ELSE jsonb_set(site_draft, '{brand}', COALESCE(site_draft->'brand', '{}'::jsonb) || jsonb_build_object('logoUrl', $3::text)) END,
                    branding = CASE WHEN $3::text = '' THEN COALESCE(branding, '{}'::jsonb) - 'logoUrl' ELSE branding END
             WHERE id = $2`,
            [JSON.stringify(values), req.tenant.id, logo === undefined ? null : logo]);
        invalidateTenantCache(req.tenant.slug);
        const fresh = await loadCustomSiteRow(req.tenant.id);
        res.json({ success: true, message: 'Your website is live.', ...customSiteState(fresh) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('[Tenants/Custom Site Publish]', err.message);
        res.status(500).json({ error: 'Failed to publish your website.' });
    }
});

router.delete('/:slug/custom-site/draft', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        const row = await loadCustomSiteRow(req.tenant.id);
        if (!row) return res.status(404).json({ error: 'This business uses the template website.' });
        await query(`UPDATE tenants SET custom_site_draft = NULL, updated_at = NOW() WHERE id = $1`, [req.tenant.id]);
        res.json({ success: true, ...customSiteState({ ...row, custom_site_draft: null }) });
    } catch (err) {
        console.error('[Tenants/Custom Site Discard]', err.message);
        res.status(500).json({ error: 'Failed to discard the draft.' });
    }
});

// ── Media Library ─────────────────────────────────────────────────────────────
// Upload body is the raw file (Content-Type = file mime). Metadata travels in headers
// so large videos don't have to be base64-encoded through JSON.
router.post('/:slug/media',
    authenticate,
    requireTenantOwnership('tenant_admin'),
    express.raw({ type: ['image/*', 'video/*', 'audio/*'], limit: MAX_UPLOAD_BYTES + 1024 }),
    async (req, res) => {
        try {
            if (!Buffer.isBuffer(req.body)) {
                return res.status(415).json({ error: 'Send the file itself as the request body with its Content-Type.' });
            }
            const media = await storeMedia(req.tenant.id, {
                buffer: req.body,
                mime: req.headers['content-type'],
                filename: decodeURIComponent(String(req.headers['x-file-name'] || 'upload')),
                width: req.headers['x-media-width'],
                height: req.headers['x-media-height'],
                duration: req.headers['x-media-duration']
            });
            res.status(201).json({ success: true, media });
        } catch (err) {
            if (err.status) return res.status(err.status).json({ error: err.message });
            console.error('[Tenants/Media Upload]', err.message);
            res.status(500).json({ error: 'Upload failed. Please try again.' });
        }
    }
);

router.get('/:slug/media', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    try {
        res.json(await listMedia(req.tenant.id));
    } catch (err) {
        console.error('[Tenants/Media List]', err.message);
        res.status(500).json({ error: 'Failed to load your media library.' });
    }
});

router.delete('/:slug/media/:mediaId', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.mediaId)) return res.status(400).json({ error: 'Invalid media id.' });
    try {
        const removed = await deleteMedia(req.tenant.id, req.params.mediaId);
        if (!removed) return res.status(404).json({ error: 'File not found.' });
        res.json({ success: true });
    } catch (err) {
        console.error('[Tenants/Media Delete]', err.message);
        res.status(500).json({ error: 'Failed to delete the file.' });
    }
});

// ── Rescheduling policy ───────────────────────────────────────────────────────
const { normalizePolicy: normalizeReschedulePolicy } = require('../../services/bookingReschedule');

router.get('/:slug/reschedule-policy', authenticate, requireTenantOwnership('tenant_admin', 'staff'), async (req, res) => {
    res.json({ policy: normalizeReschedulePolicy(req.tenant.reschedule_policy || {}) });
});

router.put('/:slug/reschedule-policy', authenticate, requireTenantOwnership('tenant_admin'), async (req, res) => {
    const policy = normalizeReschedulePolicy(req.body?.policy || {});
    try {
        await query(`UPDATE tenants SET reschedule_policy = $1, updated_at = NOW() WHERE id = $2`, [JSON.stringify(policy), req.tenant.id]);
        invalidateTenantCache(req.tenant.slug);
        res.json({ success: true, policy });
    } catch (err) {
        console.error('[Tenants/Reschedule Policy]', err.message);
        res.status(500).json({ error: 'Failed to save the rescheduling policy.' });
    }
});

module.exports = router;
