const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('public plans link to signup and distinguish new Professional subscriptions from upgrades', () => {
    const home = read('public/index.html');
    for (const plan of ['standard', 'professional']) {
        assert.ok(home.includes('/onboarding?plan=' + plan));
    }
    for (const price of ['US$31.67', 'US$24.99', 'US$56.66']) {
        assert.ok(home.includes(price));
        assert.ok(read('public/guides/domains.html').includes(price));
    }
    assert.match(home, /one US\$56\.66 monthly PayPal subscription/);
    assert.match(home, /add-on is for existing subscribers/);
    assert.doesNotMatch(home, /Professional starts with the Standard trial/);
    assert.ok(home.includes('<!-- PUBLIC_TENANT_LINKS -->'));
});

test('custom domain messaging explicitly separates connection from domain purchase', () => {
    for (const file of ['public/index.html', 'public/guides/domains.html', 'public/faq.html', 'public/terms.html', 'frontend/src/pages/OnboardingWizard/OnboardingWizard.jsx', 'admin/custom-domain.html', 'admin/js/customDomain.js', 'server/routes/v1/customDomain.js']) {
        const content = read(file);
        assert.match(content, /registrar/i, file);
        assert.match(content, /(?:buy|purchase|sell|supply|registration)/i, file);
    }
    assert.doesNotMatch(read('public/index.html'), /Domain registration and renewal sold separately/);
});

test('guides are linked, indexed and have one main heading', () => {
    for (const name of ['features', 'templates', 'shop', 'jamaica', 'domains']) {
        const route = '/guides/' + name;
        assert.ok(read('public/index.html').includes(route));
        assert.ok(read('public/sitemap.xml').includes(route + '</loc>'));
        assert.equal(read('public' + route + '.html').match(/<h1\b/g)?.length, 1);
    }
});

test('existing signups default to no interest and new subscriptions preserve tier and verified PayPal plan', async t => {
    const db = new PGlite();
    t.after(() => db.close());
    await db.exec(`
        CREATE TABLE pending_signups (signup_token text, tenant_slug text, tenant_name text,
            admin_email text, admin_password_hash text, admin_owner_name text, theme_id text,
            plan_id text, terms_version text, terms_accepted_at timestamptz,
            terms_acceptance_ip text, terms_acceptance_user_agent text);
        CREATE TABLE tenants (slug text, name text, plan_id text, theme_id text,
            paypal_subscription_id text, paypal_plan_id text, subscription_status text, billing_method text);
        INSERT INTO pending_signups DEFAULT VALUES;
        INSERT INTO tenants DEFAULT VALUES;`);
    const migrations = read('server/db/connection.js').match(/ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS (?:custom_domain_interest|signup_tier|paypal_checkout_plan_id|paypal_checkout_trial_days|custom_domain_included) [^`]+/g);
    for (const table of ['pending_signups', 'tenants']) {
        for (const query of migrations) await db.exec(query);
        assert.equal((await db.query('SELECT custom_domain_interest FROM ' + table)).rows[0].custom_domain_interest, false);
    }
    const pending = read('server/routes/v1/payments.js').match(/INSERT INTO pending_signups [^`]+/)[0];
    const provision = read('server/services/provisioning.js').match(/INSERT INTO tenants [^`]+custom_domain_interest[^`]+/)[0];
    for (const interest of [true, false]) {
        const kind = interest ? "professional" : "standard";
        const paypalPlan = interest ? "P-PRO" : "P-BASE";
        const [signup] = (await db.query(pending + ' RETURNING *',
            ['token', null, 'Sample', 'test@example.org', 'hash', 'Owner', null, 'starter', '1', null, null, interest, kind, paypalPlan, interest ? 0 : 7])).rows;
        const [tenant] = (await db.query(provision, ['sample', signup.tenant_name, signup.plan_id,
            null, 'sub', paypalPlan, interest ? 'paid' : 'trial', signup.custom_domain_interest, interest, null])).rows;
        assert.equal(tenant.billing_method, null, 'PayPal signups are not marked as manual billing');
        assert.equal(tenant.plan_id, 'starter');
        assert.equal(tenant.custom_domain_interest, interest);
        assert.equal(tenant.custom_domain_included, interest);
        assert.equal(signup.signup_tier, kind);
        assert.equal(signup.paypal_checkout_plan_id, paypalPlan);
    }
});

 test('Professional plan is validated independently and cannot fall back to Standard', () => {
    const { getPayPalSignupConfig, validateProfessionalPlan, signupConfigForPending } = require('../server/services/paypalConfig');
    const backup = process.env.PAYPAL_PROFESSIONAL_PLAN_ID;
    try {
        delete process.env.PAYPAL_PROFESSIONAL_PLAN_ID;
        assert.equal(getPayPalSignupConfig('professional').planId, '');
        process.env.PAYPAL_PROFESSIONAL_PLAN_ID = 'P-PRO';
        assert.equal(getPayPalSignupConfig('professional').planId, 'P-PRO');
        assert.equal(signupConfigForPending({signup_tier:'professional',paypal_checkout_plan_id:'P-VERIFIED'}).planId,'P-VERIFIED');
        const regular = {tenure_type:'REGULAR', frequency:{interval_unit:'MONTH',interval_count:1},total_cycles:0,pricing_scheme:{fixed_price:{value:'56.66',currency_code:'USD'}}};
        assert.equal(validateProfessionalPlan({status:'ACTIVE', billing_cycles:[regular]}), 0);
        assert.throws(() => validateProfessionalPlan({status:'ACTIVE',billing_cycles:[{...regular, pricing_scheme:{fixed_price:{value:'31.67',currency_code:'USD'}}}]}), /56\.66/);
        const trial = {tenure_type:'TRIAL',frequency:{interval_unit:'DAY',interval_count:7},total_cycles:1,pricing_scheme:{fixed_price:{value:'56.66',currency_code:'USD'}}};
        assert.throws(() => validateProfessionalPlan({status:'ACTIVE',billing_cycles:[trial,regular]}), /introductory/);
    } finally {
        if (backup === undefined) delete process.env.PAYPAL_PROFESSIONAL_PLAN_ID;
        else process.env.PAYPAL_PROFESSIONAL_PLAN_ID = backup;
    }
 });
 test('homepage contains substantive previews with responsive interactive controls', () => {
    const home = read('public/index.html');
    for (const id of ['business-tools','live-preview','industry-previews','shop-preview','getting-started','pricing','questions']) assert.ok(home.includes('id="'+id+'"'));
    assert.match(home, /id="spaceFrame"/);
    assert.match(home, /data-shop-gallery/);
    assert.match(home, /<details><summary>/);
 });
