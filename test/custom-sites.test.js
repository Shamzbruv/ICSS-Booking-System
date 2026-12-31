const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const db = new PGlite();
const connection = require('../server/db/connection');
connection.query = (sql, params) => db.query(sql, params);
connection.transaction = fn => db.transaction(fn);

const sites = require('../server/services/customSites');
const KEY = 'step-to-it-vacation-tours';
const ENV = { RESERVED_WEBSITES: ` Owner@Example.com = ${KEY} , broken, someone@example.com=unknown-site` };

let ready;
function setup() {
    ready ||= db.exec(`
        CREATE TABLE tenants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, slug text UNIQUE, branding jsonb,
            site_config jsonb, custom_site_key text, active boolean DEFAULT true, is_test_account boolean DEFAULT false,
            updated_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
        CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, email text, role text);
        CREATE TABLE services (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, name text, description text, image_url text,
            duration_minutes int, price numeric DEFAULT 0, payment_requirement_type text, active boolean DEFAULT true, created_at timestamptz DEFAULT now());
        CREATE TABLE bookings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid);
        CREATE TABLE booking_intake_forms (tenant_id uuid, scope text, definition jsonb, PRIMARY KEY (tenant_id, scope));
    `);
    return ready;
}

async function tenant(slug, email, { starter = true } = {}) {
    const { rows: [t] } = await db.query(`INSERT INTO tenants (name, slug, branding) VALUES ($1, $2, '{"timezone":"America/Jamaica"}') RETURNING *`, ['Step to It Vacation Tours', slug]);
    await db.query(`INSERT INTO users (tenant_id, email, role) VALUES ($1, $2, 'tenant_admin')`, [t.id, email]);
    if (starter) await db.query(`INSERT INTO services (tenant_id, name) VALUES ($1, 'Wash & Set'), ($1, 'Silk Press')`, [t.id]);
    return t;
}

test('reservations come from the environment, lower-cased, unknown sites ignored', () => {
    const map = sites.parseReservations(ENV);
    assert.deepEqual([...map], [['owner@example.com', KEY]]);
    assert.equal(sites.parseReservations({}).size, 0);
});

test('signup with the reserved email gets the site, its services and trip questions in place of the template', async () => {
    await setup();
    const t = await tenant('step-to-it', 'owner@example.com');
    assert.equal(await sites.applyReservationForSignup(db, t.id, 'someone-else@example.com', ENV), null);
    assert.equal(await sites.applyReservationForSignup(db, t.id, ' OWNER@example.com ', ENV), KEY);

    const { rows: [row] } = await db.query('SELECT custom_site_key, branding FROM tenants WHERE id=$1', [t.id]);
    assert.equal(row.custom_site_key, KEY);
    assert.equal(row.branding.primaryColor, '#102e42');
    assert.equal(row.branding.timezone, 'America/Jamaica', 'existing branding is kept');

    const { rows: active } = await db.query('SELECT id, name, price FROM services WHERE tenant_id=$1 AND active ORDER BY created_at', [t.id]);
    assert.deepEqual(active.map(s => s.name), sites.SITES[KEY].services.map(s => s.name));
    assert.ok(active.every(s => Number(s.price) === 0));
    const { rows: off } = await db.query('SELECT name FROM services WHERE tenant_id=$1 AND NOT active', [t.id]);
    assert.deepEqual(off.map(s => s.name).sort(), ['Silk Press', 'Wash & Set']);

    const { rows: forms } = await db.query('SELECT scope, definition FROM booking_intake_forms WHERE tenant_id=$1', [t.id]);
    assert.equal(forms.length, 7);
    const transfer = forms.find(f => f.scope === active.find(s => s.name === 'Airport Transfer').id).definition;
    assert.equal(transfer.enabled, true);
    assert.ok(transfer.fields.some(f => f.label === 'Arrival airport' && f.required && f.options.length === 4));

    // One business per site: a second signup with the same email keeps its template.
    const other = await tenant('step-to-it-2', 'owner@example.com');
    assert.equal(await sites.applyReservationForSignup(db, other.id, 'owner@example.com', ENV), null);
    const { rows: [otherRow] } = await db.query('SELECT custom_site_key FROM tenants WHERE id=$1', [other.id]);
    assert.equal(otherRow.custom_site_key, null);
});

test('a business that already took bookings keeps its other services', async () => {
    await setup();
    await db.query('DELETE FROM tenants');
    const t = await tenant('busy', 'busy@example.com');
    await db.query('INSERT INTO bookings (tenant_id) VALUES ($1)', [t.id]);
    assert.equal(await sites.applyCustomSite(db, t.id, KEY), true);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM services WHERE tenant_id=$1 AND active', [t.id]);
    assert.equal(rows[0].n, 9);
});

test('on boot, an owner who signed up before the reservation existed gets the site once', async () => {
    await setup();
    await db.exec('DELETE FROM tenants; DELETE FROM users; DELETE FROM services; DELETE FROM booking_intake_forms');
    const t = await tenant('early', 'owner@example.com');
    assert.deepEqual(await sites.claimReservedSites(fn => db.transaction(fn), ENV), [KEY]);
    assert.deepEqual(await sites.claimReservedSites(fn => db.transaction(fn), ENV), []);
    const { rows: [row] } = await db.query('SELECT custom_site_key FROM tenants WHERE id=$1', [t.id]);
    assert.equal(row.custom_site_key, KEY);
});

test('the custom home page links every tour to the real booking page and carries no demo parts', () => {
    const html = sites.renderCustomHome({ site_config: { contact: { phone: '+1 876 555 0100', email: 'bad<script>' } } }, {
        key: KEY, head: '<title>Step to It</title>', bookUrl: '/step-to-it/book',
        services: [{ id: 'svc-1', name: 'River Rafting' }, { id: 'svc-2', name: 'Airport Transfer' }]
    });
    assert.match(html, /<title>Step to It<\/title>/);
    assert.doesNotMatch(html, /noindex|__SITE_DATA__|<!-- SITE_HEAD -->|data:image|id="operator"|messageDialog|localStorage/);
    const data = JSON.parse(html.match(/<script type="application\/json" id="site-data">(.*?)<\/script>/s)[1]);
    const { tours, ...rest } = data;
    assert.deepEqual(rest, {
        bookUrl: '/step-to-it/book', services: { 'river rafting': 'svc-1', 'airport transfer': 'svc-2' },
        transferService: 'Airport Transfer', content: {}, logo: '', contact: { phone: '+1 876 555 0100', email: '' }
    });
    assert.equal(tours.length, 6);
    // Every tour books the matching service by its real name.
    for (const tour of tours) assert.ok(sites.SITES[KEY].services.some((service) => service.name === tour.service), tour.service);
    for (const image of ['hero', 'tour0', 'tour5']) assert.ok(fs.existsSync(path.join(root, 'public/images/custom-sites/step-to-it', image + '.webp')));
});

test('routes, provisioning and the booking page are wired to the custom site', () => {
    const routes = read('server/routes/tenantSites.js');
    assert.match(routes, /custom_site_key/);
    assert.match(routes, /\['home', 'book', 'shop', 'order'\]/);
    assert.match(read('server/services/provisioning.js'), /SAVEPOINT reserved_website[\s\S]*applyReservationForSignup/);
    assert.match(read('server/app.js'), /claimReservedSites/);
    assert.match(read('server/routes/v1/public.js'), /custom_site: Boolean\(getCustomSite/);
    assert.match(read('frontend/src/pages/PublicBookingPage/PublicBookingPage.jsx'), /CustomSiteBooking/);
    assert.doesNotMatch(read('server/services/customSites.js'), /@gmail\.com/i, 'customer emails stay out of the repository');
});


test('website builder: every editable field matches the page, and saved wording and photos are applied safely', async () => {
    const page = sites.readPage(sites.SITES[KEY]);
    const fields = sites.editableFields(KEY);
    const textFields = fields.filter((field) => ['text', 'title', 'textarea'].includes(field.type) && !field.key.startsWith('tour.'));
    for (const field of textFields) {
        const match = page.match(new RegExp(`<(\\w+)\\b[^>]*data-edit="${field.key.replace(/\./g, '\\.')}"[^>]*>([\\s\\S]*?)</\\1>`));
        assert.ok(match, `page marks ${field.key}`);
        assert.equal(match[2].replace(/&#39;/g, "'"), sites.richHtml(field.default, { highlight: field.type === 'title' }).replace(/&#39;/g, "'"), `default wording of ${field.key}`);
    }
    assert.equal(new Set(fields.map((f) => f.key)).size, fields.length, 'field keys are unique');

    const mediaId = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const owns = async (ids) => new Set(ids.filter((id) => id === mediaId));
    const values = await sites.normalizeCustomContent(KEY, {
        'hero.title': 'Feel *Jamaica*\nwith us <script>',
        'hero.intro': '  Make every moment of your island getaway count. Discover rivers, waterfalls, sunsets and adventures — or let us help you get from the airport to your next destination.  ',
        'tour.2.title': 'Dunn’s River Falls & Blue Hole',
        'tour.2.photo': `/media/${mediaId.toUpperCase()}`,
        'hero.photo': '/images/custom-sites/step-to-it/hero.webp',
        'tours.intro': '',
        'contact.phone': '+1 (876) 555-0100',
        'photos.illustrative': 'off',
        'made.up': 'ignored'
    }, { ownsMedia: owns });
    assert.deepEqual(values, {
        'hero.title': 'Feel *Jamaica*\nwith us <script>',
        'tour.2.title': 'Dunn’s River Falls & Blue Hole',
        'tour.2.photo': `/media/${mediaId}`,
        'contact.phone': '+1 (876) 555-0100',
        'photos.illustrative': 'off'
    }, 'unchanged, emptied and unknown fields are dropped');

    const refuse = (input, pattern) => assert.rejects(sites.normalizeCustomContent(KEY, input, { ownsMedia: owns }), pattern);
    await refuse({ 'hero.photo': '/media/11111111-1111-4111-8111-111111111111' }, /no longer in your media library/);
    await refuse({ 'hero.photo': 'https://evil.example/x.png' }, /upload the photo again/);
    await refuse({ 'hero.eyebrow': 'x'.repeat(61) }, /too long/);
    await refuse({ 'contact.email': 'not-an-email' }, /valid email/);
    await refuse({ 'contact.phone': 'call me' }, /phone number/);
    await refuse({ 'photos.illustrative': 'maybe' }, /on or off/);
    await assert.rejects(sites.normalizeCustomContent('nope', {}, { ownsMedia: owns }), /custom website/);

    const html = sites.renderCustomHome({ site_config: {}, custom_site_content: values }, { key: KEY, head: '', bookUrl: '/s/book', services: [] });
    assert.match(html, /<h1 data-edit="hero.title">Feel <em>Jamaica<\/em><br>with us &lt;script&gt;<\/h1>/);
    assert.doesNotMatch(html, /with us <script>/);
    assert.match(html, /<body data-hide-illustrative>/);
    assert.match(html, /data-edit="hero.intro">Make every moment/, 'untouched wording stays');
    const data = JSON.parse(html.match(/<script type="application\/json" id="site-data">(.*?)<\/script>/s)[1]);
    assert.equal(data.content['tour.2.photo'], `/media/${mediaId}`);
    assert.deepEqual(data.contact, { phone: '+1 (876) 555-0100', email: '' });

    const schema = sites.editorSchema(KEY, { site_config: { contact: { phone: '876-555-0199', email: 'hi@example.com' } } });
    const contact = schema.find((section) => section.title === 'Contact & footer').fields;
    assert.equal(contact.find((f) => f.key === 'contact.phone').default, '876-555-0199');
    assert.equal(contact.find((f) => f.key === 'contact.email').default, 'hi@example.com');
    assert.ok(!JSON.stringify(schema).includes('=>'));
});

test('website builder shows the custom page editor for custom sites', () => {
    const builder = read('admin/customize.html');
    assert.match(builder, /CustomSiteEditor/);
    assert.match(read('admin/js/customSiteEditor.js'), /custom-site`;[\s\S]*\$\{this\.base\}\/draft/);
    assert.match(read('server/assets/custom-sites/step-to-it-vacation-tours.html'), /has\('builder'\)&&window.parent!==window/);
    assert.match(read('server/assets/custom-sites/step-to-it-vacation-tours.html'), /e.origin!==location.origin/);
});


test('website builder: the logo is the business logo, shown in the page and used for the browser tab', async () => {
    const mediaId = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const current = `/media/${mediaId}`;
    const tenant = { site_config: { brand: { logoUrl: `https://icssbookings.com${current}` } } };
    assert.equal(sites.siteLogo(tenant), current);
    assert.equal(sites.siteLogo({ branding: { logoUrl: 'https://evil.example/logo.png' } }), '');
    const logoField = sites.editorSchema(KEY, tenant)[0].fields.find((f) => f.key === 'brand.logo');
    assert.equal(logoField.default, current, 'the editor starts from the business logo');

    const other = '6ba7b810-9dad-41d1-80b4-00c04fd430c8';
    const owns = async (ids) => new Set(ids.filter((id) => [mediaId, other].includes(id)));
    const clean = (values, t = tenant) => sites.normalizeCustomContent(KEY, values, { ownsMedia: owns, tenant: t });
    assert.deepEqual(await clean({ 'brand.logo': current }), {}, 'an unchanged logo is not saved again');
    assert.deepEqual(await clean({ 'brand.logo': `/media/${other}`, 'brand.showName': 'off' }), { 'brand.logo': `/media/${other}`, 'brand.showName': 'off' });
    assert.deepEqual(await clean({ 'brand.logo': '' }), { 'brand.logo': '' }, 'an emptied logo removes it');
    assert.deepEqual(await clean({ 'brand.logo': '' }, {}), {}, 'nothing to remove without a logo');
    await assert.rejects(clean({ 'brand.logo': '/media/11111111-1111-4111-8111-111111111111' }), /no longer in your media library/);

    const html = sites.renderCustomHome({ site_config: {} }, { key: KEY, head: '', bookUrl: '/s/book', services: [], logo: current });
    assert.equal(JSON.parse(html.match(/<script type="application\/json" id="site-data">(.*?)<\/script>/s)[1]).logo, current);
    const unsafe = sites.renderCustomHome({ site_config: {} }, { key: KEY, head: '', bookUrl: '/s/book', services: [], logo: 'javascript:alert(1)' });
    assert.equal(JSON.parse(unsafe.match(/<script type="application\/json" id="site-data">(.*?)<\/script>/s)[1]).logo, '');

    const routes = read('server/routes/v1/tenants.js');
    assert.match(routes, /delete values\['brand\.logo'\]/, 'publish moves the logo out of the page wording');
    assert.match(routes, /jsonb_build_object\('logoUrl', \$3::text\)/, 'publish saves it as the business logo');
    assert.match(read('server/app.js'), /apple-touch-icon\\\.png/);
});


test('publishes Empress on its existing account without touching unrelated services or accounts', async () => {
    await setup();
    const { rows: [empress] } = await db.query(
        'INSERT INTO tenants (name, slug, branding) VALUES ($1, $2, $3) RETURNING id',
        ['Empresslegitimatecleaningservice', sites.EMPRESS_SLUG, { timezone: 'America/Jamaica' }]);
    const { rows: [other] } = await db.query(
        "INSERT INTO tenants (name, slug) VALUES ('Empresslegitimatecleaningservice', 'other-cleaning-account') RETURNING id");
    await db.query(`INSERT INTO services (tenant_id, name) VALUES
        ($1, 'Garden Consultation'), ($1, 'Lawn Care Visit'), ($1, 'Other real service'), ($2, 'Lawn Care Visit')`,
    [empress.id, other.id]);

    assert.equal(await sites.claimEmpressSite(fn => db.transaction(fn)), true);
    assert.equal(await sites.claimEmpressSite(fn => db.transaction(fn)), false);
    const { rows: [claimed] } = await db.query('SELECT * FROM tenants WHERE id = $1', [empress.id]);
    assert.equal(claimed.custom_site_key, sites.EMPRESS_SITE);
    assert.equal(claimed.name, 'Empress Legitimate Cleaning Services');
    assert.equal(claimed.branding.timezone, 'America/Jamaica');
    const { rows: services } = await db.query('SELECT id, name, active, price FROM services WHERE tenant_id = $1 ORDER BY name', [empress.id]);
    assert.deepEqual(services.map(({ name, active }) => [name, active]), [
        ['Garden Consultation', false], ['General Cleaning', true], ['Lawn Care Visit', false], ['Other real service', true]
    ]);
    const { rows: [existing] } = await db.query('SELECT active FROM services WHERE tenant_id = $1', [other.id]);
    assert.equal(existing.active, true);
    const { rows: [intake] } = await db.query('SELECT definition FROM booking_intake_forms WHERE tenant_id=$1 AND scope=$2',
        [empress.id, services[1].id]);
    assert.equal(intake.definition.fields.length, 6);
    assert.equal(intake.definition.enabled, true);
    const html = sites.renderCustomHome(claimed, {
        key: sites.EMPRESS_SITE, head: '<title>Empress</title>', bookUrl: '/' + sites.EMPRESS_SLUG + '/book', services
    });
    assert.ok(html.includes('href="/' + sites.EMPRESS_SLUG + '/book"'));
    assert.match(html, /What you can request/);
    assert.doesNotMatch(html, /__BOOK_LINK__|View Team Demo|sample booking requests|localStorage/i);
});
