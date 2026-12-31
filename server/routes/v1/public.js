/**
 * Public Routes — /api/v1/public
 * No authentication required. Tenant-aware.
 * Used by the customer-facing booking widget.
 */

const { getJmdPerUsdRate } = require('../../services/currencyConversion');
const express = require('express');
const router  = express.Router();
const { query } = require('../../db/connection');
const { normalizeDepositConfig } = require('../../services/paymentRules');
const { publicGatewaySummary, checkoutMethodsFor } = require('../../services/paymentGateways');
const { themeKeyForName } = require('../../services/siteConfig');
const { readShopSettings } = require('../../services/shop');
const { getCustomSite } = require('../../services/customSites');
const { WHATSAPP_TERMS_VERSION, getWhatsAppPreferences } = require('../../services/whatsappPreferences');

// GET /api/v1/public/tenant — Expose safe branding for the booking widget
router.get('/tenant', async (req, res) => {
    const {
        id, name, slug, plan_id, branding, theme_id,
        default_payment_mode, manual_payment_enabled, bank_transfer_instructions,
        after_hours_requests_enabled, after_hours_fee, after_hours_fee_currency, paypal_payments_enabled
    } = req.tenant;

    let themeSlug = 'Universal Services';
    let themeCode = 'universal';
    if (theme_id) {
        try {
            const tRes = await query(`SELECT name,category FROM themes WHERE id = $1`, [theme_id]);
            if (tRes.rows.length > 0) {
                // Convert names like "Iron & Blade" to "barber" or whatever the template name is.
                // Or just use the theme name to derive the component name.
                // Wait, it's better to get the actual file name. Let's just return the raw name.
                themeSlug = tRes.rows[0].name;
                const category = String(tRes.rows[0].category || '').toLowerCase();
                themeCode = category.includes('nail') ? 'nail-tech' : category.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            }
        } catch(e) {}
    }

    const safeBranding = {
        businessName:   name,
        primaryColor:   branding?.primaryColor   || '#D4AF37',
        accentColor:    branding?.accentColor    || '#D4AF37',
        logoUrl:        branding?.logoUrl        || null,
        bookingTagline: branding?.bookingTagline || null,
        location:       branding?.location       || null,
        badge1:         branding?.badge1         || null,
        badge2:         branding?.badge2         || null,
        timezone:       branding?.timezone       || 'America/Jamaica',
        bookingFooterNote: branding?.bookingFooterNote || null,
        stylists:       branding?.stylists       || [],
        serviceSectionImageUrl: branding?.serviceSectionImageUrl || null
        ,customPalette: branding?.customPalette || {}
    };

    const [whatsapp, newsletter] = await Promise.all([
        getWhatsAppPreferences(id).catch(err => {
            console.error('[Public/WhatsApp]', err.message);
            return null;
        }),
        query('SELECT enabled FROM newsletter_settings WHERE tenant_id=$1', [id]).catch(err => {
            console.error('[Public/Newsletter]', err.code || err.name);
            return { rows: [] };
        })
    ]);

    res.set('Cache-Control', 'no-store').json({
        name,
        slug,
        newsletter_enabled: Boolean(newsletter.rows[0]?.enabled),
        whatsapp_available: Boolean(whatsapp?.enabled && whatsapp.platform_enabled),
        whatsapp_terms_version: WHATSAPP_TERMS_VERSION,
        plan: plan_id,
        branding: safeBranding,
        layout: req.tenant.layout,
        themeName: themeSlug,
        themeCode,
        default_payment_mode: default_payment_mode || 'none',
        manual_payment_enabled: Boolean(manual_payment_enabled),
        bank_transfer_instructions: bank_transfer_instructions || null,
        after_hours_requests_enabled: Boolean(after_hours_requests_enabled),
        after_hours_fee: Number(after_hours_fee || 0),
        after_hours_fee_currency: after_hours_fee_currency === 'USD' ? 'USD' : 'JMD'
        ,paypal_payments_enabled: Boolean(paypal_payments_enabled)
        ,payment_gateways: publicGatewaySummary(req.tenant)
        // Methods customers can choose on services that use the business default (first = preselected).
        ,checkout_methods: checkoutMethodsFor(req.tenant, { payment_mode: 'tenant_default' })
        // Shown when a service and its payment method use different currencies (e.g. US$ price, Lynk in J$).
        ,jmd_per_usd: getJmdPerUsdRate()
        ,themeKey: themeKeyForName(themeSlug)
        // Published website only — drafts are delivered to the builder preview via postMessage.
        ,site: req.tenant.site_config || null
        // A custom-designed home page replaces the template website (server/services/customSites.js).
        ,custom_site: Boolean(getCustomSite(req.tenant.custom_site_key))
        ,custom_booking_mode: getCustomSite(req.tenant.custom_site_key)?.bookingMode || null
        // Online shop: the website only shows a Shop page when the business switched it on.
        ,shop: (() => { const shop = readShopSettings(req.tenant); return { enabled: shop.enabled, title: shop.title }; })()
    });
});

// GET /api/v1/public/services — List tenant's active services
router.get('/services', async (req, res) => {
    try {
        const result = await query(
            `SELECT id, name, description, image_url, duration_minutes, buffer_time_minutes, price, currency, pricing_rules,
                    payment_mode, payment_requirement_type, deposit_type, deposit_amount,
                    (SELECT f.definition FROM booking_intake_forms f
                     WHERE f.tenant_id=services.tenant_id AND f.scope IN ('all',services.id::text)
                     ORDER BY CASE WHEN f.scope=services.id::text THEN 0 ELSE 1 END LIMIT 1) AS intake_form
             FROM services
             WHERE tenant_id = $1 AND active = true
             ORDER BY name ASC`,
            [req.tenant.id]
        );
        res.json({ services: result.rows.map(row => {
            const service = normalizeDepositConfig(row);
            service.intake_form = row.intake_form?.enabled ? row.intake_form : null;
            return service;
        }) });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch services.' });
    }
});

// POST /api/v1/public/designs — Submit a design inquiry (public)
router.post('/designs', async (req, res) => {
    const {
        customerName, customerEmail, customerPhone,
        designName, gender, fabric, targetDate,
        description, bookingDate, bookingTime,
        photoBase64, photoName
    } = req.body;

    if (!customerName || !customerEmail || !description) {
        return res.status(400).json({ error: 'customerName, customerEmail, and description are required.' });
    }

    try {
        await query(
            `INSERT INTO design_inquiries
             (tenant_id, customer_name, customer_email, customer_phone,
              design_name, gender, fabric, target_date, description,
              booking_date, booking_time, has_photo)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
                req.tenant.id, customerName, customerEmail, customerPhone || '',
                designName || '', gender || '', fabric || '', targetDate || null,
                description.substring(0, 2000),
                bookingDate || null, bookingTime || null,
                Boolean(photoBase64)
            ]
        );

        // Fire email notification async
        const { sendDesignInquiryEmail } = require('../../services/email');
        sendDesignInquiryEmail({
            customerName, customerEmail, customerPhone,
            designName, gender, fabric, targetDate, description,
            photoBase64, photoName
        }, req.tenant).catch(console.error);

        res.status(201).json({ success: true });
    } catch (err) {
        console.error('[Public/Designs]', err.message);
        res.status(500).json({ error: 'Failed to submit inquiry.' });
    }
});

// GET /api/v1/public/provisioning-status/:signupToken
router.get('/provisioning-status/:signupToken', async (req, res) => {
    const { signupToken } = req.params;
    
    // Basic UUID format check
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(signupToken)) {
        return res.status(400).json({ error: 'Invalid token format.' });
    }

    try {
        const result = await query(
            `SELECT status, tenant_slug
             FROM pending_signups
             WHERE signup_token = $1`,
            [signupToken]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Provisioning session not found.' });
        }

        const signup = result.rows[0];
        
        // Map to minimal state
        let returnStatus = signup.status; // pending, provisioned, failed

        // Check if there's an active job to show 'processing'
        if (returnStatus === 'pending') {
             const jobRes = await query(`SELECT status FROM provisioning_jobs WHERE signup_token = $1 ORDER BY created_at DESC LIMIT 1`, [signupToken]);
             if (jobRes.rows.length > 0) {
                 const jobStatus = jobRes.rows[0].status;
                 if (jobStatus === 'pending') returnStatus = 'processing';
                 else if (jobStatus === 'failed') returnStatus = 'failed';
                 else if (jobStatus === 'completed') returnStatus = 'provisioned';
             }
        }

        res.json({
            status: returnStatus,
            // Only return slug if fully provisioned to prevent premature redirects
            tenant_slug: returnStatus === 'provisioned' ? signup.tenant_slug : null
        });
    } catch (err) {
        console.error('[Provisioning Status Error]', err.message);
        res.status(500).json({ error: 'Internal server error.' });
    }
});

module.exports = router;
