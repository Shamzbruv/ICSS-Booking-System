/**
 * Custom-designed websites.
 *
 * A few businesses get a bespoke, hand-built home page instead of a template website. The page lives
 * in server/assets/custom-sites/<key>.html; tenants.custom_site_key switches it on for one business.
 * Booking, the shop and order tracking stay on the normal ICSS pages.
 *
 * A custom site can be reserved for a signup email ahead of time with the RESERVED_WEBSITES variable,
 * "email=site-key" pairs separated by commas (kept in the environment so customer emails never sit in
 * the repository). When that email signs up, whichever template they picked, provisioning switches the
 * site on and replaces the template's starter services with the site's own services and questions.
 * A reservation is used once: after a business holds the site, later signups are not changed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { normalizeDefinition } = require('./bookingIntake');
const { safeJson } = require('./tenantSeo');

const ASSET_DIR = path.join(__dirname, '..', 'assets', 'custom-sites');

const contactChoice = {
    label: 'How should we contact you about your quote?', type: 'single', required: true,
    options: ['WhatsApp', 'Email', 'Phone call']
};

const SITES = {
    'step-to-it-vacation-tours': {
        file: 'step-to-it-vacation-tours.html',
        title: name => `${name} | Explore Jamaica`,
        description: 'Explore Jamaica with river rafting, river tubing, Dunn’s River Falls, Negril sunsets, Appleton Estate and ATV tours, plus airport transfers. Request a personalized quote.',
        image: '/images/custom-sites/step-to-it/hero.webp',
        branding: {
            primaryColor: '#102e42', accentColor: '#c7f45b', location: 'Jamaica',
            bookingTagline: 'Tours and airport transfers across Jamaica'
        },
        transferService: 'Airport Transfer',
        services: [
            ['River Rafting', 'A relaxing bamboo raft journey through lush Jamaican river scenery.', 'tour'],
            ['River Tubing', 'Float along a tropical river surrounded by green riverside views.', 'tour'],
            ['Dunn’s River Falls', 'Visit the cascading limestone terraces of one of Jamaica’s best-known landmarks.', 'tour'],
            ['Negril Sunset', 'An evening by the Caribbean Sea in Negril as the sky turns gold.', 'tour'],
            ['Appleton Estate', 'Discover Jamaica’s rum-making heritage in the Nassau Valley.', 'tour'],
            ['ATV Experiences', 'An off-road adventure on Jamaica’s tropical trails.', 'tour'],
            ['Airport Transfer', 'A ride from the airport to your hotel, villa or town, with an optional return trip.', 'transfer']
        ].map(([name, description, form]) => ({ name, description, form, duration: form === 'tour' ? 120 : 60 })),
        forms: {
            tour: {
                title: 'Your trip details',
                description: 'Dermain uses these details to prepare your personalized quote. Pricing and availability are confirmed with you directly.',
                fields: [
                    { label: 'Group size', type: 'number', required: true, help: 'Everyone travelling, including children.' },
                    { label: 'Hotel or pickup area', type: 'short', required: true, help: 'Hotel name or town.' },
                    contactChoice,
                    { label: 'Other experiences or special requests', type: 'long', required: false, help: 'Want to combine tours? Tell us here.' }
                ]
            },
            transfer: {
                title: 'Your transfer details',
                description: 'Choose your arrival date and time above, then tell us about your flight and destination. Pricing and availability are confirmed with you directly.',
                fields: [
                    { label: 'Arrival airport', type: 'single', required: true, options: ['Sangster International Airport (MBJ)', 'Norman Manley International Airport (KIN)', 'Ian Fleming International Airport (OCJ)', 'Other airport'] },
                    { label: 'Flight number', type: 'short', required: false, help: 'For example AA 123.' },
                    { label: 'Passenger count', type: 'number', required: true },
                    { label: 'Destination', type: 'short', required: true, help: 'Hotel, villa or town.' },
                    { label: 'Luggage', type: 'short', required: true, help: 'For example 4 suitcases and 2 carry-ons.' },
                    { label: 'Do you also need a return trip?', type: 'single', required: true, options: ['No, one-way only', 'Yes, return transfer needed', 'Not sure yet'] },
                    contactChoice,
                    { label: 'Anything else', type: 'long', required: false, help: 'Child seats, extra stops or other requests.' }
                ]
            }
        }
    }
};

const pageCache = new Map();

function getCustomSite(key) {
    return typeof key === 'string' && Object.hasOwn(SITES, key) ? SITES[key] : null;
}

function readPage(site) {
    if (!pageCache.has(site.file)) pageCache.set(site.file, fs.readFileSync(path.join(ASSET_DIR, site.file), 'utf8'));
    return pageCache.get(site.file);
}

/** RESERVED_WEBSITES="owner@example.com=site-key, other@example.com=site-key" → Map(email → key). */
function parseReservations(env = process.env) {
    const reservations = new Map();
    for (const entry of String(env.RESERVED_WEBSITES || '').split(',')) {
        const [rawEmail, rawKey] = entry.split('=');
        const email = String(rawEmail || '').trim().toLowerCase();
        const key = String(rawKey || '').trim();
        if (!email || !email.includes('@')) continue;
        if (!getCustomSite(key)) {
            console.warn(`[CustomSites] Ignoring a reservation for an unknown website "${key}".`);
            continue;
        }
        reservations.set(email, key);
    }
    return reservations;
}

/**
 * Switch a business onto a custom site. Runs inside the caller's transaction.
 * Returns false when nothing changed (already has a custom site, or the site belongs to someone else).
 */
async function applyCustomSite(db, tenantId, key) {
    const site = getCustomSite(key);
    if (!site) return false;
    const { rows } = await db.query(
        `UPDATE tenants SET custom_site_key = $2, branding = COALESCE(branding, '{}'::jsonb) || $3::jsonb
         WHERE id = $1 AND custom_site_key IS NULL
           AND NOT EXISTS (SELECT 1 FROM tenants other WHERE other.custom_site_key = $2)
         RETURNING id`,
        [tenantId, key, JSON.stringify(site.branding)]);
    if (!rows.length) return false;

    const names = site.services.map(service => service.name);
    // The template's starter services make no sense here, but never touch a business that already took bookings.
    const { rows: [usage] } = await db.query('SELECT COUNT(*)::int AS bookings FROM bookings WHERE tenant_id = $1', [tenantId]);
    if (!usage.bookings) {
        await db.query('UPDATE services SET active = false WHERE tenant_id = $1 AND NOT (lower(name) = ANY($2::text[]))',
            [tenantId, names.map(name => name.toLowerCase())]);
    }

    for (const service of site.services) {
        const existing = await db.query('SELECT id FROM services WHERE tenant_id = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1', [tenantId, service.name]);
        let serviceId = existing.rows[0]?.id;
        if (serviceId) {
            await db.query('UPDATE services SET active = true WHERE id = $1', [serviceId]);
        } else {
            const inserted = await db.query(
                `INSERT INTO services (tenant_id, name, description, image_url, duration_minutes, price, payment_requirement_type)
                 VALUES ($1, $2, $3, NULL, $4, 0, 'none') RETURNING id`,
                [tenantId, service.name, service.description, service.duration]);
            serviceId = inserted.rows[0].id;
        }
        const definition = normalizeDefinition({ ...site.forms[service.form], enabled: true });
        await db.query(
            `INSERT INTO booking_intake_forms (tenant_id, scope, definition) VALUES ($1, $2, $3)
             ON CONFLICT (tenant_id, scope) DO NOTHING`,
            [tenantId, String(serviceId), JSON.stringify(definition)]);
    }
    return true;
}

/** Called while a signup is provisioned: switch on the site reserved for this email, if any. */
async function applyReservationForSignup(db, tenantId, email, env = process.env) {
    const key = parseReservations(env).get(String(email || '').trim().toLowerCase());
    if (!key) return null;
    return (await applyCustomSite(db, tenantId, key)) ? key : null;
}

/**
 * On boot: a reserved email that signed up before the reservation was configured still gets its site.
 * Each reservation is applied at most once.
 */
async function claimReservedSites(transaction, env = process.env) {
    const applied = [];
    for (const [email, key] of parseReservations(env)) {
        const done = await transaction(async client => {
            const taken = await client.query('SELECT 1 FROM tenants WHERE custom_site_key = $1', [key]);
            if (taken.rows.length) return false;
            const { rows } = await client.query(
                `SELECT u.tenant_id FROM users u JOIN tenants t ON t.id = u.tenant_id
                 WHERE lower(u.email) = $1 AND u.role = 'tenant_admin' AND t.custom_site_key IS NULL
                 ORDER BY t.created_at DESC LIMIT 1`, [email]);
            if (!rows.length) return false;
            return applyCustomSite(client, rows[0].tenant_id, key);
        });
        if (done) applied.push(key);
    }
    for (const key of applied) console.log(`[CustomSites] Switched on the reserved "${key}" website.`);
    return applied;
}

/** The custom home page with this business's SEO head, booking link, services and contact details. */
function renderCustomHome(tenant, { key, head, bookUrl, services }) {
    const site = getCustomSite(key);
    const contact = tenant.site_config?.contact || {};
    const serviceIds = Object.fromEntries(services.map(service => [String(service.name).toLowerCase(), service.id]));
    const data = {
        bookUrl,
        services: serviceIds,
        transferService: site.transferService,
        contact: {
            phone: String(contact.whatsapp || contact.phone || '').slice(0, 40),
            email: /^[^\s@<>]+@[^\s@<>]+$/.test(contact.email || '') ? contact.email : ''
        }
    };
    return readPage(site)
        .replace('<!-- SITE_HEAD -->', () => head)
        .replace('__SITE_DATA__', () => safeJson(data));
}

module.exports = { SITES, getCustomSite, parseReservations, applyCustomSite, applyReservationForSignup, claimReservedSites, renderCustomHome };
