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

const STEP_IMG = '/images/custom-sites/step-to-it/';
const EMPRESS_IMG = '/images/custom-sites/empress/';
const EMPRESS_SITE = 'empress-legitimate-cleaning-services';
const EMPRESS_SLUG = 'empresslegitimatecleaningservice';
const QUOTE_PRICING_NOTE = 'Pricing agreed directly with the business.';

// Field helpers for the "Your website" editor. Text defaults must match the page's own markup
// (test/custom-sites.test.js checks this). In headings, a new line is a line break and *words* are highlighted.
const text = (key, label, value, max = 120) => ({ key, label, type: 'text', default: value, max });
const title = (key, label, value, max = 90) => ({ key, label, type: 'title', default: value, max });
const para = (key, label, value, max = 500) => ({ key, label, type: 'textarea', default: value, max });
const photo = (key, label, value) => ({ key, label, type: 'photo', default: value });

const STEP_TOURS = [
    { id: 'rafting', service: 'River Rafting', category: 'Unwind', image: 'tour0', description: 'Picture a gentle bamboo raft journey through lush, leafy Jamaican river scenery. A relaxing way to enjoy the island’s natural surroundings.' },
    { id: 'tubing', service: 'River Tubing', category: 'Water adventure', image: 'tour1', description: 'Float along a tropical river, surrounded by green riverside views. Ask Dermain about the right tubing experience for your group.' },
    { id: 'falls', service: 'Dunn’s River Falls', category: 'Iconic Jamaica', image: 'tour2', description: 'Discover the cascading limestone terraces and tropical scenery of one of Jamaica’s best-known natural landmarks. Enquire about a visit with your group.' },
    { id: 'negril', service: 'Negril Sunset', category: 'Laid-back escape', image: 'tour3', description: 'Wind down by the Caribbean Sea as the sky turns gold. Explore an evening itinerary around Negril with your group.' },
    { id: 'appleton', service: 'Appleton Estate', category: 'Culture & heritage', image: 'tour4', description: 'Discover Jamaica’s rum-making heritage and the landscape of the Nassau Valley. Ask Dermain to confirm the options available for your visit.' },
    { id: 'atv', service: 'ATV Experiences', category: 'Outdoor adventure', image: 'tour5', description: 'Explore Jamaica’s tropical trails on an off-road adventure. Dermain can confirm suitable options, safety requirements and availability for your group.' }
].map(tour => ({ ...tour, title: tour.service, photo: `${STEP_IMG}${tour.image}.webp` }));

const contactChoice = {
    label: 'How should we contact you about your quote?', type: 'single', required: true,
    options: ['WhatsApp', 'Email', 'Phone call']
};

const SITES = {
    [EMPRESS_SITE]: {
        file: 'empress-legitimate-cleaning-services.html',
        title: name => `${name} | General Cleaning in Jamaica`,
        description: 'Request General Cleaning with Empress Legitimate Cleaning Services in Jamaica. Tell us what needs cleaning and choose your preferred date and time.',
        image: `${EMPRESS_IMG}hero.jpg`,
        bookingMode: 'quote',
        starterServices: ['garden consultation', 'lawn care visit'],
        branding: {
            primaryColor: '#173d31', accentColor: '#43644d', location: 'Jamaica',
            bookingTagline: 'Request a General Cleaning quote',
            bookingFooterNote: 'Empress will confirm the scope, price and appointment after reviewing your request.'
        },
        editable: [
            { title: 'Logo', fields: [
                { key: 'brand.logo', label: 'Business logo', type: 'logo', default: '' },
                { key: 'brand.showName', label: 'Show the business name next to the logo', type: 'toggle', default: 'on' }
            ] },
            { title: 'Homepage', fields: [
                title('hero.title', 'Main heading', 'A cleaner space,\n*booked on your time.*'),
                para('hero.intro', 'Introduction', 'Tell Empress what you’d like cleaned, choose the date and time that suit you, and send a request right from your phone.'),
                photo('hero.photo', 'Main photo', `${EMPRESS_IMG}hero.jpg`),
                para('service.intro', 'General Cleaning introduction', 'When the rooms you use every day need attention, tell us what would make the biggest difference. You can ask about an entire home or highlight the rooms you want the team to focus on.'),
                photo('service.photo', 'General Cleaning photo', `${EMPRESS_IMG}service.webp`)
            ] },
            { title: 'Rooms and cleaning scope', fields: [
                para('rooms.kitchens', 'Kitchens', 'Request attention for counters, sinks and the floor where you cook and prep.'),
                para('rooms.bathrooms', 'Bathrooms', 'Point out sinks, mirrors or surfaces that need extra attention.'),
                para('rooms.bedrooms', 'Bedrooms', 'Share the room count and whether to focus on floors or accessible surfaces.'),
                para('rooms.living', 'Living areas', 'Ask about floors and everyday surfaces where people gather.')
            ] },
            { title: 'Contact and photography', fields: [
                { key: 'contact.phone', label: 'Phone number', type: 'phone', default: '' },
                { key: 'contact.email', label: 'Email address', type: 'email', default: '' },
                { key: 'photos.illustrative', label: 'Show “illustrative photography” notes', type: 'toggle', default: 'on' }
            ] }
        ],
        services: [{
            name: 'General Cleaning', description: 'Tell Empress which rooms need attention and what matters most. Pricing and the final visit details are agreed directly with the team.',
            form: 'cleaning', duration: 60
        }],
        forms: {
            cleaning: {
                title: 'Tell us about the space',
                description: 'Your answers help Empress work out the scope and price before confirming the visit.',
                fields: [
                    { label: 'Property type', type: 'single', required: true, options: ['House', 'Apartment', 'Townhouse', 'Office', 'Other'] },
                    { label: 'Approximate size or room count', type: 'short', required: true, help: 'For example, two bedrooms and one bathroom.' },
                    { label: 'Parish or general area', type: 'short', required: true, help: 'A parish or neighbourhood is enough for the first request.' },
                    { label: 'Areas that need attention', type: 'multiple', required: true, options: ['Kitchen', 'Bathrooms', 'Bedrooms', 'Living areas', 'Other'] },
                    { label: 'Second date or time you could do', type: 'short', required: false },
                    { label: 'Special instructions', type: 'long', required: false, help: 'Tell us what to prioritise or any rooms to skip.' }
                ]
            }
        }
    },
    'step-to-it-vacation-tours': {
        file: 'step-to-it-vacation-tours.html',
        title: name => `${name} | Explore Jamaica`,
        description: 'Explore Jamaica with river rafting, river tubing, Dunn’s River Falls, Negril sunsets, Appleton Estate and ATV tours, plus airport transfers. Request a personalized quote.',
        image: '/images/custom-sites/step-to-it/hero.webp',
        tours: STEP_TOURS,
        editable: [
            { title: 'Logo & browser tab', fields: [
                { key: 'brand.logo', label: 'Logo (also the icon in the browser tab)', type: 'logo', default: '' },
                { key: 'brand.showName', label: 'Show the business name next to the logo', type: 'toggle', default: 'on' }
            ] },
            { title: 'Top of the page', fields: [
                text('hero.eyebrow', 'Small heading', 'THE ISLAND IS CALLING', 60),
                title('hero.title', 'Main heading', 'Explore Jamaica\nwith *Step to It.*'),
                para('hero.intro', 'Introduction', 'Make every moment of your island getaway count. Discover rivers, waterfalls, sunsets and adventures — or let us help you get from the airport to your next destination.'),
                photo('hero.photo', 'Main photo (also used in the closing banner)', `${STEP_IMG}hero.webp`)
            ] },
            { title: 'Tours section', fields: [
                text('tours.eyebrow', 'Small heading', 'FIND YOUR ADVENTURE', 60),
                title('tours.title', 'Heading', 'Six ways to experience\nthe real Jamaica.'),
                para('tours.intro', 'Introduction', 'Pick a tour to see what your day could look like. Mix and match experiences, or request a quote for your group.'),
                para('tours.note', 'Note under the tours', 'Photography is illustrative. Dermain confirms tour details, inclusions, rates, durations and availability for every request.', 300)
            ] },
            ...STEP_TOURS.map((tour, index) => ({ title: `Tour: ${tour.service}`, fields: [
                text(`tour.${index}.title`, 'Tour name', tour.title, 60),
                text(`tour.${index}.category`, 'Label on the photo', tour.category, 40),
                para(`tour.${index}.description`, 'Description', tour.description, 400),
                photo(`tour.${index}.photo`, 'Photo', tour.photo)
            ] })),
            { title: 'Airport transfers', fields: [
                text('transfer.eyebrow', 'Small heading', 'FROM TOUCHDOWN TO TAKEOFF', 60),
                title('transfer.title', 'Heading', 'Land in Jamaica.\n*Leave the ride to us.*'),
                para('transfer.intro', 'Introduction', 'Request your airport transfer with your arrival date and time, passengers, luggage and destination. Need a ride back? Tell us that too.')
            ] },
            { title: 'Quote request', fields: [
                text('quote.eyebrow', 'Small heading', 'LET\'S MAKE A PLAN', 60),
                title('quote.title', 'Heading', 'Tell us about\nyour trip.'),
                para('quote.intro', 'Introduction', 'Whether you’re planning a day out with friends or arriving with your family, send your details so Dermain can prepare the right quote.'),
                text('quote.noteTitle', 'Tip heading', 'Travelling as a group?', 60),
                para('quote.noteText', 'Tip text', 'Include everyone in your party and let us know if you want to combine experiences.', 300)
            ] },
            { title: 'How it works', fields: [
                text('how.eyebrow', 'Small heading', 'HOW IT WORKS', 60),
                title('how.title', 'Heading', 'From idea to island adventure.'),
                para('how.intro', 'Introduction', 'A simple enquiry today could be the start of your next unforgettable trip.', 300),
                text('how.1.title', 'Step 1 heading', 'Choose your experience', 60),
                para('how.1.text', 'Step 1 text', 'Browse tours or choose an airport transfer.', 200),
                text('how.2.title', 'Step 2 heading', 'Share your trip details', 60),
                para('how.2.text', 'Step 2 text', 'Tell us your dates, group size and pickup or destination.', 200),
                text('how.3.title', 'Step 3 heading', 'Confirm with Dermain', 60),
                para('how.3.text', 'Step 3 text', 'Receive your personalized quote and confirm availability directly.', 200)
            ] },
            { title: 'Closing banner', fields: [
                text('end.eyebrow', 'Small heading', 'YOUR JAMAICA STARTS HERE', 60),
                title('end.title', 'Heading', 'Ready to step\ninto something new?')
            ] },
            { title: 'Contact & footer', fields: [
                { key: 'contact.phone', label: 'Phone / WhatsApp number', type: 'phone', default: '' },
                { key: 'contact.email', label: 'Email address', type: 'email', default: '' },
                para('footer.tagline', 'Footer text (shown when no phone or email is set)', 'Send your trip details and we’ll get back to you with a personalized quote.', 300),
                { key: 'photos.illustrative', label: 'Show “illustrative photography” notes (switch off once you use your own photos)', type: 'toggle', default: 'on' }
            ] }
        ],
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
    if (!usage.bookings && site.starterServices) {
        await db.query('UPDATE services SET active = false WHERE tenant_id = $1 AND lower(name) = ANY($2::text[])',
            [tenantId, site.starterServices]);
    } else if (!usage.bookings) {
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

// The existing Empress account signed up before its production site was ready.
async function claimEmpressSite(transaction) {
    return transaction(async client => {
        const { rows: [tenant] } = await client.query(
            `SELECT id FROM tenants
             WHERE slug = $1 AND lower(name) = $1 AND active = true AND NOT is_test_account
               AND custom_site_key IS NULL FOR UPDATE`,
            [EMPRESS_SLUG]);
        if (!tenant || !await applyCustomSite(client, tenant.id, EMPRESS_SITE)) return false;
        await client.query('UPDATE tenants SET name = $2, updated_at = NOW() WHERE id = $1',
            [tenant.id, 'Empress Legitimate Cleaning Services']);
        return true;
    });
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

// ── Editable content ("Your website" editor in the Website Builder) ─────────────────────────────

const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/** Plain text to page markup: a new line is a line break; *words* are highlighted (headings only). */
function richHtml(value, { highlight = true } = {}) {
    return String(value).split('\n').map(line => {
        const safe = escapeHtml(line);
        return highlight ? safe.replace(/\*([^*]+)\*/g, '<em>$1</em>') : safe;
    }).join('<br>');
}

function editableFields(key) {
    return (getCustomSite(key)?.editable || []).flatMap(section => section.fields);
}

/** The business logo as a /media/<id> path, or '' (the logo is shared with the booking page, Google and the tab icon). */
function siteLogo(tenant) {
    const value = tenant?.site_config?.brand?.logoUrl ?? tenant?.branding?.logoUrl;
    const match = /^(?:https:\/\/(?:www\.)?icssbookings\.com)?\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(String(value || ''));
    return match ? `/media/${match[1].toLowerCase()}` : '';
}

/** The editor's description of the page: sections and fields, with defaults (contact and logo from the business). */
function editorSchema(key, tenant) {
    const contact = siteContact(tenant || {});
    const fromBusiness = { 'contact.phone': contact.phone, 'contact.email': contact.email, 'brand.logo': siteLogo(tenant) };
    return (getCustomSite(key)?.editable || []).map(section => ({
        title: section.title,
        fields: section.fields.map(field => ({ ...field, default: fromBusiness[field.key] ?? field.default }))
    }));
}

function badContent(message) {
    return Object.assign(new Error(message), { status: 400 });
}

const MEDIA_URL = /^\/media\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Clean what the editor sends. Only fields the page has are kept, and only when they differ from
 * the page's own wording (so later wording fixes still reach untouched fields). Photos must be
 * the business's own uploads: `ownsMedia(ids)` resolves to the set of ids that are its images.
 */
async function normalizeCustomContent(key, input, { ownsMedia, tenant = {} }) {
    const fields = editorSchema(key, tenant).flatMap(section => section.fields);
    if (!fields.length) throw badContent('This business does not have a custom website.');
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const values = {};
    const photos = [];
    for (const field of fields) {
        if (source[field.key] === undefined || source[field.key] === null) continue;
        let value = String(source[field.key]).replace(/\r\n?/g, '\n');
        if (field.type === 'text' || field.type === 'phone' || field.type === 'email') value = value.replace(/\s+/g, ' ');
        value = value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim();
        if (field.type === 'toggle') {
            if (!['on', 'off'].includes(value)) throw badContent(`${field.label}: choose on or off.`);
        } else if (field.type === 'photo' || field.type === 'logo') {
            if (value === field.default) continue;
            if (!value) {
                if (field.type === 'logo') { values[field.key] = ''; continue; } // Remove the logo.
                continue; // An emptied photo goes back to the page's own photo.
            }
            const match = MEDIA_URL.exec(value);
            if (!match) throw badContent(`${field.label}: upload the photo again.`);
            photos.push({ field, id: match[1].toLowerCase() });
            value = `/media/${match[1].toLowerCase()}`;
        } else if (field.type === 'phone') {
            if (value && !/^\+?[\d\s().-]{7,25}$/.test(value)) throw badContent('Enter the phone number with digits only, e.g. +1 876 555 0100.');
        } else if (field.type === 'email') {
            value = value.toLowerCase();
            if (value && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(value)) throw badContent('Enter a valid email address.');
        } else {
            if (!value) continue; // An emptied text goes back to the page's own wording.
            if (value.length > field.max) throw badContent(`${field.label} is too long (${value.length} of ${field.max} characters).`);
        }
        if (field.type !== 'phone' && field.type !== 'email' && value === field.default) continue;
        values[field.key] = value;
    }
    if (photos.length) {
        const owned = await ownsMedia([...new Set(photos.map(p => p.id))]);
        const missing = photos.find(p => !owned.has(p.id));
        if (missing) throw badContent(`${missing.field.label}: that photo is no longer in your media library. Upload it again.`);
    }
    return values;
}

function siteContact(tenant, content = {}) {
    const contact = tenant.site_config?.contact || {};
    const phone = content['contact.phone'] ?? String(contact.whatsapp || contact.phone || '');
    const email = content['contact.email'] ?? (/^[^\s@<>]+@[^\s@<>]+$/.test(contact.email || '') ? contact.email : '');
    return { phone: String(phone).slice(0, 40), email: String(email).slice(0, 254) };
}

/** Put saved wording into the page's marked elements (data-edit="key"). Marked elements hold no nested tag of their own kind. */
function applyText(html, key, content) {
    const types = Object.fromEntries(editableFields(key).map(field => [field.key, field.type]));
    return html.replace(/<(h1|h2|h3|p|span|div|strong|small)\b([^>]*\bdata-edit="([\w.]+)"[^>]*)>([\s\S]*?)<\/\1>/g, (whole, tag, attrs, field, inner) => {
        const value = content[field];
        if (typeof value !== 'string' || !types[field] || ['photo', 'logo', 'toggle', 'phone', 'email'].includes(types[field])) return whole;
        return `<${tag}${attrs}>${richHtml(value, { highlight: types[field] === 'title' })}</${tag}>`;
    });
}

/** The custom home page with this business's SEO head, booking link, services, contact details and saved edits. */
function renderCustomHome(tenant, { key, head, bookUrl, services, logo = '' }) {
    const site = getCustomSite(key);
    const content = tenant.custom_site_content && typeof tenant.custom_site_content === 'object' ? tenant.custom_site_content : {};
    const serviceIds = Object.fromEntries(services.map(service => [String(service.name).toLowerCase(), service.id]));
    const data = {
        bookUrl,
        services: serviceIds,
        transferService: site.transferService,
        tours: site.tours || [],
        content,
        logo: /^\/media\/[0-9a-f-]{36}$/.test(logo) ? logo : '',
        contact: siteContact(tenant, content)
    };
    let html = applyText(readPage(site), key, content);
    if (content['photos.illustrative'] === 'off') html = html.replace('<body>', '<body data-hide-illustrative>');
    return html
        .replace('<!-- SITE_HEAD -->', () => head)
        .replaceAll('__BOOK_LINK__', () => escapeHtml(bookUrl))
        .replace('__SITE_DATA__', () => safeJson(data));
}

module.exports = {
    SITES, EMPRESS_SITE, EMPRESS_SLUG, QUOTE_PRICING_NOTE, claimEmpressSite, getCustomSite, parseReservations, applyCustomSite, applyReservationForSignup, claimReservedSites, renderCustomHome,
    editorSchema, editableFields, normalizeCustomContent, richHtml, readPage, siteLogo
};
