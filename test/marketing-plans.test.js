const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('public plans link to signup and disclose separate approval', () => {
    const home = read('public/index.html');
    for (const plan of ['standard', 'professional']) {
        assert.ok(home.includes('/onboarding?plan=' + plan));
    }
    for (const price of ['US$31.67', 'US$24.99', 'US$56.66']) {
        assert.ok(home.includes(price));
        assert.ok(read('public/guides/domains.html').includes(price));
    }
    assert.match(home, /separate PayPal approval/);
    assert.ok(home.includes('<!-- PUBLIC_TENANT_LINKS -->'));
});

test('guides are linked, indexed and have one main heading', () => {
    for (const name of ['features', 'templates', 'shop', 'jamaica', 'domains']) {
        const route = '/guides/' + name;
        assert.ok(read('public/index.html').includes(route));
        assert.ok(read('public/sitemap.xml').includes(route + '</loc>'));
        assert.equal(read('public' + route + '.html').match(/<h1\b/g)?.length, 1);
    }
});

test('existing signups default to no interest and both preferences keep starter billing', async t => {
    const db = new PGlite();
    t.after(() => db.close());
    await db.exec(`
        CREATE TABLE pending_signups (signup_token text, tenant_slug text, tenant_name text,
            admin_email text, admin_password_hash text, admin_owner_name text, theme_id text,
            plan_id text, terms_version text, terms_accepted_at timestamptz,
            terms_acceptance_ip text, terms_acceptance_user_agent text);
        CREATE TABLE tenants (slug text, name text, plan_id text, theme_id text,
            paypal_subscription_id text, paypal_plan_id text, subscription_status text);
        INSERT INTO pending_signups DEFAULT VALUES;
        INSERT INTO tenants DEFAULT VALUES;`);
    const migrations = read('server/db/connection.js').match(/ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS custom_domain_interest [^`]+/g);
    for (const table of ['pending_signups', 'tenants']) {
        for (const query of migrations) await db.exec(query);
        assert.equal((await db.query('SELECT custom_domain_interest FROM ' + table)).rows[0].custom_domain_interest, false);
    }
    const pending = read('server/routes/v1/payments.js').match(/INSERT INTO pending_signups [^`]+/)[0];
    const provision = read('server/services/provisioning.js').match(/INSERT INTO tenants [^`]+custom_domain_interest[^`]+/)[0];
    for (const interest of [true, false]) {
        const [signup] = (await db.query(pending + ' RETURNING *',
            ['token', null, 'Sample', 'test@example.org', 'hash', 'Owner', null, 'starter', '1', null, null, interest])).rows;
        const [tenant] = (await db.query(provision, ['sample', signup.tenant_name, signup.plan_id,
            null, 'sub', 'base', 'trial', signup.custom_domain_interest])).rows;
        assert.equal(tenant.plan_id, 'starter');
        assert.equal(tenant.custom_domain_interest, interest);
    }
});
