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
            site_config jsonb, custom_site_key text, created_at timestamptz DEFAULT now());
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
    assert.deepEqual(data, {
        bookUrl: '/step-to-it/book', services: { 'river rafting': 'svc-1', 'airport transfer': 'svc-2' },
        transferService: 'Airport Transfer', contact: { phone: '+1 876 555 0100', email: '' }
    });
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
