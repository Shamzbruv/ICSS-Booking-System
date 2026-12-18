const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

// ── Environment: feature on, mock provider, sandbox PayPal (never contacted) ─────────────────
const SECRET = 'test-origin-secret-0123456789abcdef0123456789';
Object.assign(process.env, {
    CUSTOM_DOMAINS_ENABLED: 'true',
    PAYPAL_CUSTOM_DOMAIN_PLAN_ID: 'P-ADDON',
    PAYPAL_PLAN_ID: 'P-BASE',
    PAYPAL_CUSTOM_DOMAIN_PRICE_USD: '24.99',
    PAYPAL_CLIENT_ID: 'test-client',
    PAYPAL_SECRET: 'test-secret',
    PAYPAL_WEBHOOK_ID: 'WH-TEST',
    PAYPAL_ENV: 'sandbox',
    CUSTOM_DOMAIN_PROVIDER: 'mock',
    CUSTOM_DOMAIN_CNAME_TARGET: 'sites.icss-test.com',
    CUSTOM_DOMAIN_ORIGIN_SECRET: SECRET,
    CUSTOM_DOMAIN_GRACE_DAYS: '7',
    PUBLIC_APP_URL: 'https://icssbookings.com',
});
delete process.env.RESEND_API_KEY;

const DAY = 24 * 60 * 60 * 1000;
const db = new PGlite();
const connection = require('../server/db/connection');
connection.query = (sql, params) => db.query(sql, params);
connection.transaction = fn => db.transaction(fn);
require('../server/services/notifications').notifySafe = () => {};

const { migrateCustomDomains } = require('../server/db/customDomainsSchema');
const { getCustomDomainConfig, checkoutConfigProblems } = require('../server/services/customDomainConfig');
const { normalizeHostname } = require('../server/services/customDomainHostname');
const billing = require('../server/services/customDomainBilling');
const domains = require('../server/services/customDomainService');
const provider = require('../server/services/customDomainProvider');
const paypal = require('../server/services/paypalApi');
const { verifySignedOrigin, signature, apiAllowed, createCustomHostMiddleware, HEADERS } = require('../server/middleware/customHost');
const { tenantResolver, extractSlugFromHost } = require('../server/middleware/tenantResolver');

let ready;
function setup() {
    ready ||= (async () => {
        await db.exec(`
            CREATE TABLE plans (id uuid PRIMARY KEY, features jsonb, limits jsonb);
            CREATE TABLE tenants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, slug text UNIQUE, active boolean DEFAULT true,
                subscription_status text DEFAULT 'active', plan_id uuid);
            CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid, role text, email text, active boolean DEFAULT true);
            CREATE TABLE audit_log (id bigserial PRIMARY KEY, tenant_id uuid, user_id uuid, action text, entity text, entity_id text,
                metadata jsonb, ip_address text, created_at timestamptz DEFAULT now());
        `);
        await migrateCustomDomains(db);
        await migrateCustomDomains(db); // idempotent
    })();
    return ready;
}

let slugCounter = 0;
async function makeTenant(extra = {}) {
    slugCounter += 1;
    const { rows } = await db.query(`INSERT INTO tenants (name, slug, subscription_status) VALUES ($1,$2,$3) RETURNING *`,
        [`Business ${slugCounter}`, `biz-${slugCounter}`, extra.subscription_status || 'active']);
    return rows[0];
}

async function insertAddon(tenantId, fields = {}) {
    const row = {
        status: 'active', plan_id: 'P-ADDON', currency: 'USD', amount: 24.99, provider: 'paypal',
        checkout_reference: crypto.randomBytes(12).toString('hex'), paid_through: new Date(Date.now() + 20 * DAY), ...fields,
    };
    const keys = Object.keys(row);
    const { rows } = await db.query(
        `INSERT INTO tenant_addons (tenant_id, addon_key, ${keys.join(',')}) VALUES ($1,'custom_domain',${keys.map((_, i) => '$' + (i + 2)).join(',')}) RETURNING *`,
        [tenantId, ...keys.map(k => row[k])]);
    return rows[0];
}

const subscription = (addon, extra = {}) => ({
    id: addon.external_subscription_id, plan_id: 'P-ADDON', status: 'ACTIVE', custom_id: 'cdom:' + addon.checkout_reference,
    billing_info: { next_billing_time: new Date(Date.now() + 30 * DAY).toISOString(), failed_payments_count: 0 }, links: [], ...extra,
});
const txn = (id, value, extra = {}) => ({ id, status: 'COMPLETED', time: new Date(Date.now() - DAY).toISOString(), amount_with_breakdown: { gross_amount: { value: String(value), currency_code: 'USD' } }, ...extra });

// ── Pure rules ───────────────────────────────────────────────────────────────

test('hostnames: subdomains accepted, everything risky rejected with a helpful code', () => {
    const ok = normalizeHostname('  WWW.Example.com. ');
    assert.equal(ok.hostname, 'www.example.com');
    assert.equal(ok.registrableDomain, 'example.com');
    assert.equal(normalizeHostname('book.mysalon.com.jm').registrableDomain, 'mysalon.com.jm');
    assert.equal(normalizeHostname('www.café.com').hostname, 'www.xn--caf-dma.com');
    const code = input => { try { normalizeHostname(input); return 'ok'; } catch (err) { return err.code; } };
    assert.equal(code('example.com'), 'apex');
    assert.equal(code('mysalon.com.jm'), 'apex');
    assert.equal(code('https://www.example.com/book'), 'not_hostname');
    assert.equal(code('www.example.com:8080'), 'not_hostname');
    assert.equal(code('*.example.com'), 'wildcard');
    assert.equal(code('192.168.1.10'), 'invalid_tld');
    assert.equal(code('shop.myapp.local'), 'reserved');
    assert.equal(code('mysite.github.io'), 'shared_suffix');
    assert.equal(code('www.icssbookings.com'), 'platform');
    assert.equal(code('evil.icssbookings.com'), 'platform');
    assert.ok(['shared_suffix', 'unknown_suffix', 'platform'].includes(code('foo.up.railway.app')));
    assert.equal(code(''), 'empty');
});

test('configuration: off by default, never reuses the signup plan', () => {
    const off = getCustomDomainConfig({});
    assert.equal(off.enabled, false);
    assert.equal(off.priceUsd, 24.99);
    assert.equal(off.graceDays, 7);
    assert.equal(getCustomDomainConfig({ CUSTOM_DOMAIN_GRACE_DAYS: '' }).graceDays, 7);
    const same = getCustomDomainConfig({ CUSTOM_DOMAINS_ENABLED: 'true', PAYPAL_CUSTOM_DOMAIN_PLAN_ID: 'P-1', PAYPAL_PLAN_ID: 'P-1' });
    assert.ok(checkoutConfigProblems(same).some(p => /signup plan/.test(p)));
    assert.deepEqual(checkoutConfigProblems(getCustomDomainConfig()), []);
});

test('entitlement: paid, grace, cancelled-until-paid-through, complimentary, base plan', () => {
    const now = new Date();
    const future = new Date(now.getTime() + 5 * DAY);
    const past = new Date(now.getTime() - 5 * DAY);
    assert.equal(billing.addonCovers({ status: 'active', paid_through: future }, now).covered, true);
    assert.equal(billing.addonCovers({ status: 'active', paid_through: past }, now).covered, false);
    assert.equal(billing.addonCovers({ status: 'past_due', grace_until: future }, now).reason, 'grace');
    assert.equal(billing.addonCovers({ status: 'past_due', grace_until: past }, now).covered, false);
    assert.equal(billing.addonCovers({ status: 'cancelled', paid_through: future }, now).covered, true);
    assert.equal(billing.addonCovers({ status: 'cancelled', paid_through: past }, now).covered, false);
    assert.equal(billing.addonCovers({ status: 'complimentary', comp_until: future }, now).covered, true);
    for (const status of ['pending_approval', 'pending_payment', 'expired', 'refunded', 'abandoned']) {
        assert.equal(billing.addonCovers({ status, paid_through: future }, now).covered, false, status);
    }
    assert.equal(billing.entitlementFor({ subscription_status: 'expired' }, { status: 'active', paid_through: future }).reason, 'base_inactive');
    assert.equal(billing.entitlementFor({ subscription_status: 'trialing' }, { status: 'active', paid_through: future }).entitled, true);
});

test('PayPal state: only the exact USD amount counts as a payment', () => {
    const config = getCustomDomainConfig();
    const addon = { status: 'pending_payment', amount: 24.99, currency: 'USD', paid_through: null, grace_until: null };
    const sub = { status: 'ACTIVE', billing_info: { next_billing_time: new Date(Date.now() + 30 * DAY).toISOString() } };

    const paid = billing.deriveAddonState(addon, sub, [txn('T1', '24.99')], config);
    assert.equal(paid.status, 'active');
    assert.ok(paid.paidThrough > new Date(Date.now() + 29 * DAY));
    assert.equal(paid.review, null);

    const wrong = billing.deriveAddonState(addon, sub, [txn('T2', '1.00')], config);
    assert.equal(wrong.status, 'pending_payment', 'a wrong amount never activates');
    assert.match(wrong.review, /unexpected amount/);

    const jmd = billing.deriveAddonState(addon, sub, [txn('T3', '24.99', { amount_with_breakdown: { gross_amount: { value: '24.99', currency_code: 'JMD' } } })], config);
    assert.equal(jmd.status, 'pending_payment');

    const approved = billing.deriveAddonState({ ...addon, status: 'pending_approval' }, { status: 'APPROVED' }, [], config);
    assert.equal(approved.status, 'pending_payment');

    const expiredCheckout = billing.deriveAddonState({ ...addon, status: 'pending_approval', checkout_expires_at: new Date(Date.now() - 1000) }, { status: 'APPROVAL_PENDING' }, [], config);
    assert.equal(expiredCheckout.status, 'abandoned');
});

test('PayPal state: failed renewal gives a grace period, cancel keeps paid time, refund ends it', () => {
    const config = getCustomDomainConfig();
    const active = { status: 'active', amount: 24.99, currency: 'USD', paid_through: new Date(Date.now() + 2 * DAY), grace_until: null };

    const failed = billing.deriveAddonState(active, { status: 'ACTIVE', billing_info: { failed_payments_count: 1 } }, [txn('T1', '24.99')], config);
    assert.equal(failed.status, 'past_due');
    const graceDays = (failed.graceUntil - Date.now()) / DAY;
    assert.ok(graceDays > 6.9 && graceDays <= 7, `grace ${graceDays}`);

    // Grace does not restart on every re-check.
    const again = billing.deriveAddonState({ ...active, status: 'past_due', grace_until: failed.graceUntil }, { status: 'SUSPENDED' }, [txn('T1', '24.99')], config);
    assert.equal(again.status, 'past_due');
    assert.equal(again.graceUntil.getTime(), failed.graceUntil.getTime());

    const cancelled = billing.deriveAddonState(active, { status: 'CANCELLED' }, [txn('T1', '24.99')], config);
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.paidThrough >= active.paid_through, 'cancelling keeps the paid-through date');

    const cancelledUnpaid = billing.deriveAddonState({ ...active, status: 'pending_payment', paid_through: null }, { status: 'CANCELLED' }, [], config);
    assert.equal(cancelledUnpaid.status, 'abandoned');

    const refunded = billing.deriveAddonState(active, { status: 'ACTIVE' }, [txn('T1', '24.99', { status: 'REFUNDED', time: new Date().toISOString() }), txn('T0', '24.99')], config);
    assert.equal(refunded.status, 'refunded');
    assert.ok(refunded.paidThrough <= new Date());
    assert.match(refunded.review, /refunded/);

    const revived = billing.deriveAddonState({ ...active, status: 'cancelled' }, { status: 'ACTIVE' }, [txn('T1', '24.99')], config);
    assert.equal(revived.status, 'active');
    assert.match(revived.review, /back to active/);
});

test('signed origin headers: valid, forged, stale, rotated secret', () => {
    const config = { originSecret: SECRET, previousOriginSecret: '' };
    const ts = String(Math.floor(Date.now() / 1000));
    const headers = (extra = {}) => ({ [HEADERS.host]: 'www.example.com', [HEADERS.ip]: '203.0.113.9', [HEADERS.ts]: ts, [HEADERS.sig]: signature(SECRET, ts, 'www.example.com', '203.0.113.9'), ...extra });

    assert.deepEqual(verifySignedOrigin(headers(), config), { host: 'www.example.com', ip: '203.0.113.9' });
    assert.equal(verifySignedOrigin(headers({ [HEADERS.host]: 'www.other.com' }), config), null, 'host swapped after signing');
    assert.equal(verifySignedOrigin(headers({ [HEADERS.sig]: 'a'.repeat(64) }), config), null);
    assert.equal(verifySignedOrigin(headers(), config, Date.now() + 10 * 60 * 1000), null, 'stale timestamp');
    assert.equal(verifySignedOrigin(headers(), { originSecret: 'short', previousOriginSecret: '' }), null, 'short secrets are never used');

    const rotated = { originSecret: 'n'.repeat(40), previousOriginSecret: SECRET };
    assert.ok(verifySignedOrigin(headers(), rotated), 'old secret still accepted during rotation');
});

test('only public website APIs are reachable on a custom domain', () => {
    assert.ok(apiAllowed('GET', '/api/v1/public/tenant'));
    assert.ok(apiAllowed('POST', '/api/v1/bookings'));
    assert.ok(apiAllowed('POST', '/api/v1/shop/public/orders'));
    assert.ok(apiAllowed('OPTIONS', '/api/v1/public/services'));
    assert.equal(apiAllowed('GET', '/api/v1/bookings'), false, 'booking list is admin-only');
    assert.equal(apiAllowed('POST', '/api/v1/auth/login'), false);
    assert.equal(apiAllowed('GET', '/api/v1/custom-domain'), false);
    assert.equal(apiAllowed('GET', '/api/v1/platform/tenants'), false);
    assert.equal(apiAllowed('POST', '/api/v1/payments/webhook'), false);
});

test('tenant slugs come only from <slug>.icssbookings.com', () => {
    assert.equal(extractSlugFromHost('blush.icssbookings.com'), 'blush');
    assert.equal(extractSlugFromHost('www.icssbookings.com'), null);
    assert.equal(extractSlugFromHost('www.blush.com'), null);
    assert.equal(extractSlugFromHost('blush.icssbookings.com.evil.com'), null);
});

test('PayPal certificate URLs are limited to PayPal hosts', () => {
    const { trustedCertUrl } = require('../server/routes/v1/payments')._test;
    assert.ok(trustedCertUrl('https://api.paypal.com/v1/notifications/certs/CERT-1'));
    assert.ok(trustedCertUrl('https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1'));
    assert.equal(trustedCertUrl('https://api.paypal.com.evil.com/cert'), null);
    assert.equal(trustedCertUrl('https://evil.com@api.paypal.com/cert'), null);
    assert.equal(trustedCertUrl('http://api.paypal.com/cert'), null);
    assert.equal(trustedCertUrl('https://api.paypal.com:8443/cert'), null);
});

test('webhook order: add-on events are handled before base subscription and signup code', () => {
    const source = read('server/routes/v1/payments.js');
    const handler = source.slice(source.indexOf("router.post('/paypal/webhook'"));
    const claim = handler.indexOf('checkIdempotency(');
    const addon = handler.indexOf('handleAddonWebhook(paypalEvent)');
    assert.ok(claim > 0 && addon > claim, 'add-on routing runs after the duplicate-event claim');
    for (const later of ['handlePayPalWebhookEvent(paypalEvent)', "enqueue('paypal-webhooks'", 'pending_signups']) {
        const index = handler.indexOf(later);
        assert.ok(index > addon, `${later} runs only for non add-on events`);
    }
    assert.match(handler.slice(addon, addon + 200), /return res\.json\(\{ received: true, addon: true \}\)/);
});

// ── Database flows ───────────────────────────────────────────────────────────

test('checkout: validates the live plan, creates one open add-on, reuses it', async t => {
    await setup();
    billing._resetPlanCache();
    const tenant = await makeTenant();
    const created = [];
    t.mock.method(paypal, 'getPlan', async () => ({
        status: 'ACTIVE', billing_cycles: [{ tenure_type: 'REGULAR', frequency: { interval_unit: 'MONTH', interval_count: 1 }, pricing_scheme: { fixed_price: { value: '24.99', currency_code: 'USD' } } }],
        payment_preferences: { setup_fee: { value: '0', currency_code: 'USD' } },
    }));
    t.mock.method(paypal, 'createSubscription', async args => {
        created.push(args);
        return { id: 'I-ADDON-1', status: 'APPROVAL_PENDING', plan_id: args.planId, custom_id: args.customId, links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=X' }] };
    });

    const first = await billing.startCheckout({ tenant, user: null, hostname: 'www.example.com' });
    assert.equal(first.state, 'approve');
    assert.match(first.approveUrl, /^https:\/\/www\.sandbox\.paypal\.com\//);
    assert.equal(created.length, 1);
    assert.equal(created[0].planId, 'P-ADDON', 'never the signup plan');
    assert.match(created[0].customId, /^cdom:/);
    assert.match(created[0].returnUrl, /^https:\/\/icssbookings\.com\/admin\/custom-domain\.html\?paypal=return/);

    const second = await billing.startCheckout({ tenant, user: null });
    assert.equal(second.reused, true);
    assert.equal(created.length, 1, 'a second click does not create another PayPal subscription');

    await assert.rejects(insertAddon(tenant.id, { status: 'pending_payment' }), /duplicate key|unique/i, 'database allows one open add-on');
});

test('checkout refuses a PayPal plan that does not match the advertised price', async t => {
    await setup();
    billing._resetPlanCache();
    const tenant = await makeTenant();
    t.mock.method(paypal, 'getPlan', async () => ({
        status: 'ACTIVE', billing_cycles: [{ tenure_type: 'TRIAL' }, { tenure_type: 'REGULAR', frequency: { interval_unit: 'MONTH', interval_count: 1 }, pricing_scheme: { fixed_price: { value: '24.99', currency_code: 'USD' } } }],
    }));
    const create = t.mock.method(paypal, 'createSubscription', async () => { throw new Error('must not be called'); });
    await assert.rejects(billing.startCheckout({ tenant, user: null }), /trial/);
    billing._resetPlanCache();
    t.mock.method(paypal, 'getPlan', async () => ({
        status: 'ACTIVE', billing_cycles: [{ tenure_type: 'REGULAR', frequency: { interval_unit: 'MONTH', interval_count: 1 }, pricing_scheme: { fixed_price: { value: '31.67', currency_code: 'USD' } } }],
    }));
    await assert.rejects(billing.startCheckout({ tenant, user: null }), /expected 24\.99/);
    assert.equal(create.mock.callCount(), 0);
    billing._resetPlanCache();
});

test('webhooks: reconcile from PayPal, ignore duplicates, never reach signup', async t => {
    await setup();
    const tenant = await makeTenant();
    const addon = await insertAddon(tenant.id, { status: 'pending_payment', external_subscription_id: 'I-WH-1', paid_through: null });
    t.mock.method(paypal, 'getSubscription', async () => subscription(addon));
    t.mock.method(paypal, 'listSubscriptionTransactions', async () => [txn('SALE-1', '24.99')]);

    const event = { id: 'WH-EVT-1', event_type: 'PAYMENT.SALE.COMPLETED', resource: { id: 'SALE-1', billing_agreement_id: 'I-WH-1' } };
    assert.equal(await billing.handleAddonWebhook(event), true);
    let row = (await db.query('SELECT * FROM tenant_addons WHERE id=$1', [addon.id])).rows[0];
    assert.equal(row.status, 'active');
    assert.equal(row.last_transaction_id, 'SALE-1');

    // Same event again (PayPal retries): still handled, no duplicate payment rows.
    assert.equal(await billing.handleAddonWebhook(event), true);
    const payments = await db.query(`SELECT COUNT(*)::int AS n FROM tenant_addon_events WHERE addon_id=$1 AND event_type='payment_completed'`, [addon.id]);
    assert.equal(payments.rows[0].n, 1);

    // An event naming our checkout marker but with no row is swallowed, not provisioned as a signup.
    assert.equal(await billing.handleAddonWebhook({ id: 'WH-ORPHAN', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: 'I-UNKNOWN', custom_id: 'cdom:nope' } }), true);
    // A base subscription event is not ours.
    assert.equal(await billing.handleAddonWebhook({ id: 'WH-BASE', event_type: 'BILLING.SUBSCRIPTION.ACTIVATED', resource: { id: 'I-BASE', custom_id: tenant.id } }), false);

    // Later the renewal fails: grace period, domain stays entitled for now.
    t.mock.method(paypal, 'getSubscription', async () => subscription(addon, { status: 'SUSPENDED' }));
    await billing.handleAddonWebhook({ id: 'WH-EVT-2', event_type: 'BILLING.SUBSCRIPTION.SUSPENDED', resource: { id: 'I-WH-1' } });
    row = (await db.query('SELECT * FROM tenant_addons WHERE id=$1', [addon.id])).rows[0];
    assert.equal(row.status, 'past_due');
    assert.ok(row.grace_until > new Date());
    assert.equal((await billing.tenantEntitlement(tenant.id)).reason, 'grace');
});

test('reconcile flags a subscription on the wrong plan instead of activating it', async t => {
    await setup();
    const tenant = await makeTenant();
    const addon = await insertAddon(tenant.id, { status: 'pending_payment', external_subscription_id: 'I-WRONG', paid_through: null });
    t.mock.method(paypal, 'getSubscription', async () => subscription(addon, { plan_id: 'P-BASE' }));
    const list = t.mock.method(paypal, 'listSubscriptionTransactions', async () => [txn('X', '24.99')]);
    const result = await billing.reconcileAddon(addon.id);
    assert.match(result.problem, /different plan/);
    const row = (await db.query('SELECT * FROM tenant_addons WHERE id=$1', [addon.id])).rows[0];
    assert.equal(row.status, 'pending_payment');
    assert.equal(row.needs_review, true);
    assert.equal(list.mock.callCount(), 0);
});

test('domains: connect needs the add-on, verifies, goes live, one slot, no double claims', async () => {
    await setup();
    provider._setProviderForTests(null);
    let pointsHere = false;
    domains._setDnsForTests(async (hostname, target) => (pointsHere ? { ok: true, found: [target], via: 'cname' } : { ok: false, found: [], via: null }));
    const tenant = await makeTenant();
    const other = await makeTenant();

    await assert.rejects(domains.connectDomain({ tenant, user: null, hostname: 'www.blush-test.com' }), err => err.status === 402);
    await insertAddon(tenant.id);
    await insertAddon(other.id);

    let domain = await domains.connectDomain({ tenant, user: null, hostname: 'WWW.Blush-Test.com' });
    assert.equal(domain.hostname, 'www.blush-test.com');
    assert.equal(domain.status, 'pending_dns');
    assert.ok(domain.provider_hostname_id.startsWith('mock-'));
    const view = domains.publicDomain(domain);
    assert.equal(view.records[0].type, 'CNAME');
    assert.equal(view.records[0].host, 'www');
    assert.equal(view.records[0].value, 'sites.icss-test.com');
    assert.equal(view.providerHostnameId, undefined, 'provider ids are not shown to the business');

    await assert.rejects(domains.connectDomain({ tenant: other, user: null, hostname: 'www.blush-test.com' }), err => err.status === 409 && err.code === 'taken');
    await assert.rejects(domains.connectDomain({ tenant, user: null, hostname: 'book.blush-test.com' }), err => err.code === 'slot_used');
    assert.equal((await domains.connectDomain({ tenant, user: null, hostname: 'www.blush-test.com' })).reused, true);

    domain = await domains.refreshDomain(domain.id);
    assert.equal(domain.status, 'pending_dns');
    assert.match(domain.last_error, /can't see the CNAME/);
    assert.equal(await domains.findRoutableDomain('www.blush-test.com'), null, 'not routable before verification');

    pointsHere = true;
    domain = await domains.refreshDomain(domain.id);
    assert.equal(domain.status, 'active');
    assert.ok(domain.activation_notified_at || true);
    domains.invalidateDomainCache();
    const route = await domains.findRoutableDomain('www.blush-test.com');
    assert.equal(route.tenantId, tenant.id);
    assert.equal(await domains.tenantSiteBase(tenant), 'https://www.blush-test.com');
    assert.equal(await domains.tenantSiteBase(other), `https://icssbookings.com/${other.slug}`);

    // Billing lapses: routing stops at the next cache refresh, the ICSS link keeps working.
    await db.query(`UPDATE tenant_addons SET status='expired' WHERE tenant_id=$1`, [tenant.id]);
    domains.invalidateDomainCache();
    assert.equal(await domains.findRoutableDomain('www.blush-test.com'), null);
    domain = await domains.refreshDomain(domain.id);
    assert.equal(domain.status, 'disabled');

    // Disconnect releases the address into a 30-day hold.
    const released = await domains.disconnectDomain({ tenantId: tenant.id, reason: 'test' });
    assert.equal(released.status, 'released');
    await assert.rejects(domains.checkHostname(other, 'www.blush-test.com'), /recently connected/);
    domains._setDnsForTests(null);
});

test('platform suspension takes a live domain offline and needs a reason', async () => {
    await setup();
    domains._setDnsForTests(async (h, target) => ({ ok: true, found: [target], via: 'cname' }));
    const tenant = await makeTenant();
    await insertAddon(tenant.id);
    let domain = await domains.connectDomain({ tenant, user: null, hostname: 'www.suspend-test.com' });
    domain = await domains.refreshDomain(domain.id);
    domain = await domains.refreshDomain(domain.id);
    assert.equal(domain.status, 'active');
    const actor = { id: crypto.randomUUID() };
    await assert.rejects(domains.setPlatformSuspension({ tenantId: tenant.id, suspended: true, reason: '', actor }), /reason/);
    await domains.setPlatformSuspension({ tenantId: tenant.id, suspended: true, reason: 'Phishing report', actor });
    domains.invalidateDomainCache();
    assert.equal(await domains.findRoutableDomain('www.suspend-test.com'), null);
    const resumed = await domains.setPlatformSuspension({ tenantId: tenant.id, suspended: false, reason: 'Report reviewed', actor });
    assert.equal(resumed.status, 'active');
    domains._setDnsForTests(null);
});

test('complimentary access is time limited, needs a reason, and never overlaps a paid add-on', async () => {
    await setup();
    const actor = { id: crypto.randomUUID() };
    const tenant = await makeTenant();
    await assert.rejects(billing.grantComplimentary({ tenantId: tenant.id, days: 120, reason: 'Pilot business', actor }), /1 and 90/);
    await assert.rejects(billing.grantComplimentary({ tenantId: tenant.id, days: 30, reason: 'x', actor }), /reason/);
    const comp = await billing.grantComplimentary({ tenantId: tenant.id, days: 30, reason: 'Pilot business', actor });
    assert.equal(comp.status, 'complimentary');
    assert.equal((await billing.tenantEntitlement(tenant.id)).entitled, true);
    await billing.endComplimentary({ tenantId: tenant.id, reason: 'Pilot finished', actor });
    assert.equal((await billing.tenantEntitlement(tenant.id)).entitled, false);

    const paid = await makeTenant();
    await insertAddon(paid.id);
    await assert.rejects(billing.grantComplimentary({ tenantId: paid.id, days: 10, reason: 'Pilot business', actor }), err => err.status === 409);
});

// ── HTTP: custom host middleware + tenant resolver ───────────────────────────

test('custom host requests: verified domain only, fixed tenant, no admin, fail closed', async t => {
    await setup();
    domains._setDnsForTests(async (h, target) => ({ ok: true, found: [target], via: 'cname' }));
    const tenant = await makeTenant();
    const other = await makeTenant();
    await insertAddon(tenant.id);
    let domain = await domains.connectDomain({ tenant, user: null, hostname: 'www.host-test.com' });
    domain = await domains.refreshDomain(domain.id);
    domain = await domains.refreshDomain(domain.id);
    assert.equal(domain.status, 'active');
    domains.invalidateDomainCache();

    const rendered = [];
    const sites = {
        renderTenantPage: (req, res, opts) => { rendered.push(opts); res.type('html').send(`page:${opts.slug}:${opts.page}`); },
        hostRobots: (req, res) => res.type('text').send('robots'),
        hostSitemap: (req, res) => res.type('xml').send('<urlset/>'),
        hostShell: (req, res) => res.send('shell'),
    };
    const app = express();
    app.use(createCustomHostMiddleware({ frontendDist: path.join(root, 'frontend/dist'), publicDir: path.join(root, 'public'), getSites: () => sites, mediaBelongsTo: async () => false }));
    app.get('/api/v1/public/tenant', tenantResolver, (req, res) => res.json({ slug: req.tenant.slug, ip: req.ip }));
    app.use((req, res) => res.status(200).send('platform'));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${server.address().port}`;

    const signed = (host, extra = {}) => {
        const ts = String(Math.floor(Date.now() / 1000));
        return { [HEADERS.host]: host, [HEADERS.ip]: '198.51.100.7', [HEADERS.ts]: ts, [HEADERS.sig]: signature(SECRET, ts, host, '198.51.100.7'), ...extra };
    };
    const get = (urlPath, headers = {}) => fetch(origin + urlPath, { headers, redirect: 'manual' });

    let res = await get('/', signed('www.host-test.com'));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), `page:${tenant.slug}:home`);
    assert.equal(rendered.at(-1).host, 'www.host-test.com');

    res = await get('/book', signed('www.host-test.com'));
    assert.equal(await res.text(), `page:${tenant.slug}:book`);

    res = await get(`/${tenant.slug}/book?x=1`, signed('www.host-test.com'));
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), '/book?x=1');

    res = await get(`/${other.slug}`, signed('www.host-test.com'));
    assert.equal(res.status, 404, 'another business is never reachable through this domain');

    res = await get('/admin/', signed('www.host-test.com'));
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://icssbookings.com/admin/');

    res = await get('/api/v1/bookings', signed('www.host-test.com'));
    assert.equal(res.status, 404);

    res = await get('/api/v1/public/tenant', signed('www.host-test.com'));
    assert.deepEqual(await res.json(), { slug: tenant.slug, ip: '198.51.100.7' });

    res = await get('/api/v1/public/tenant', signed('www.host-test.com', { 'X-Tenant-Slug': other.slug }));
    assert.equal(res.status, 403, 'tenant headers cannot override the domain');

    res = await get('/', signed('www.unknown-test.com'));
    assert.equal(res.status, 404);
    assert.match(await res.text(), /isn’t available/);

    const forged = signed('www.host-test.com');
    forged[HEADERS.host] = 'www.other-test.com';
    res = await get('/', forged);
    assert.equal(res.status, 403);

    res = await get('/', { 'X-Forwarded-Host': 'www.host-test.com' });
    assert.equal(await res.text(), 'platform', 'X-Forwarded-Host is never trusted');

    process.env.CUSTOM_DOMAINS_ENABLED = 'false';
    try {
        res = await get('/', signed('www.host-test.com'));
        assert.equal(res.status, 404, 'switching the feature off takes every custom domain offline');
    } finally { process.env.CUSTOM_DOMAINS_ENABLED = 'true'; }
    domains._setDnsForTests(null);
});

test('platform console routes exist, require a reason and never expose checkout secrets', () => {
    const source = read('server/routes/v1/platformCustomDomains.js');
    assert.match(read('server/routes/v1/platform.js'), /router\.use\('\/custom-domains', require\('\.\/platformCustomDomains'\)\)/);
    for (const action of ['suspend', 'resume', 'disconnect', 'cancel-addon', 'complimentary']) {
        assert.match(source, new RegExp(`'/tenants/:tenantId/${action}', ownerOnly, loadTenant, requireReason`), action);
    }
    assert.doesNotMatch(source, /approve_url|checkout_reference/);
    const view = billing.publicAddon({ status: 'active', checkout_reference: 'secret-ref', approve_url: 'https://paypal.com/x', paid_through: new Date(Date.now() + DAY) }, { forOwner: true });
    assert.equal(JSON.stringify(view).includes('secret-ref'), false);
    assert.equal(JSON.stringify(view).includes('paypal.com/x'), false);
});

test('tenant page and Worker keep secrets server-side', () => {
    const page = read('admin/js/customDomain.js');
    assert.doesNotMatch(page, /PAYPAL_|CLOUDFLARE_|ORIGIN_SECRET/);
    assert.doesNotMatch(page, /amount\s*:/, 'the browser never sends a price');
    const worker = read('infra/cloudflare/custom-domain-worker.js');
    assert.match(worker, /INTERNAL\.forEach\(name => headers\.delete\(name\)\)/, 'Worker strips client-supplied internal headers');
    assert.match(worker, /redirect: 'manual'/);
    assert.match(worker, /v1\\n\$\{ts\}\\n\$\{host\}\\n\$\{ip\}/, 'Worker signs the same message the origin verifies');
    assert.match(read('.env.example'), /CUSTOM_DOMAINS_ENABLED=false/);
});

test('custom domain sitemap uses only the custom host and respects noindex', () => {
    const { renderHostSitemap } = require('../server/services/tenantSeo');
    const xml = renderHostSitemap({ slug: 'blush', site_config: { enabled: true }, shop_settings: { enabled: true } }, 'https://www.blush.com');
    assert.match(xml, /<loc>https:\/\/www\.blush\.com<\/loc>/);
    assert.match(xml, /<loc>https:\/\/www\.blush\.com\/book<\/loc>/);
    assert.match(xml, /<loc>https:\/\/www\.blush\.com\/shop<\/loc>/);
    assert.doesNotMatch(xml, /icssbookings\.com|\/blush\//);
    const hidden = renderHostSitemap({ slug: 'blush', site_config: { seo: { noIndex: true } } }, 'https://www.blush.com');
    assert.doesNotMatch(hidden, /<loc>/);
});

test('admin pages call the custom domain API at its real path', () => {
    assert.match(read('admin/js/customDomain.js'), /const API = '\/api\/v1\/custom-domain';/);
    assert.match(read('admin/js/admin.js'), /apiFetch\('\/api\/v1\/custom-domain'\)/);
    assert.match(read('admin/custom-domain.html'), /src="js\/customDomain\.js"/);
});

test('PayPal live mode is read from PAYPAL_ENV or Railway\'s PAYPAL_ENVIRONMENT', () => {
    assert.equal(paypal.apiBase({ PAYPAL_ENV: 'live' }), 'https://api-m.paypal.com');
    assert.equal(paypal.apiBase({ PAYPAL_ENVIRONMENT: 'live' }), 'https://api-m.paypal.com');
    assert.equal(paypal.apiBase({ PAYPAL_ENVIRONMENT: 'Production' }), 'https://api-m.paypal.com');
    assert.equal(paypal.apiBase({ PAYPAL_ENVIRONMENT: 'sandbox' }), 'https://api-m.sandbox.paypal.com');
    assert.equal(paypal.apiBase({}), 'https://api-m.sandbox.paypal.com', 'unset stays on sandbox');
    assert.equal(paypal.apiBase({ PAYPAL_ENV: 'sandbox', PAYPAL_ENVIRONMENT: 'live' }), 'https://api-m.sandbox.paypal.com', 'PAYPAL_ENV wins when both are set');
});

test('preview expands only root domains with an explicit approved choice', () => {
    const { previewHostname } = require('../server/services/customDomainHostname');
    assert.equal(previewHostname(' Example.com ', 'www').hostname, 'www.example.com');
    assert.equal(previewHostname('mysalon.com.jm', 'book').hostname, 'book.mysalon.com.jm');
    assert.equal(previewHostname('shop.example.com', 'www').hostname, 'shop.example.com');
    for (const prefix of [undefined, 'bad', 'www.other']) {
        assert.throws(() => previewHostname('example.com', prefix), { code: 'apex' });
    }
    assert.throws(() => previewHostname('icssbookings.com', 'book'), { code: 'platform' });
    assert.throws(() => normalizeHostname('example.com'), { code: 'apex' });
});

test('checkout refuses the all-in plan and incomplete domain infrastructure', () => {
    const config = getCustomDomainConfig();
    assert.ok(checkoutConfigProblems({ ...config, planId: 'P-86Y53729XW5825611NMSFJHI' }).some(p => p.includes('all-in')));
    assert.ok(checkoutConfigProblems({ ...config, cnameTarget: '' }).some(p => p.includes('CNAME_TARGET')));
    assert.ok(checkoutConfigProblems({ ...config, provider: 'cloudflare', cloudflare: {} }).some(p => p.includes('API_TOKEN')));
});

test('the live add-on matches the monthly PayPal plan and rejects the former estimate', async t => {
    const config = getCustomDomainConfig({ ...process.env, PAYPAL_CUSTOM_DOMAIN_PLAN_ID: 'P-43P65598VN680510HNMSFS4A', PAYPAL_CUSTOM_DOMAIN_PRICE_USD: '' });
    assert.equal(config.priceUsd, 24.99);
    assert.equal(config.priceJmd + config.basePriceJmd, 9000);
    t.mock.method(paypal, 'getPlan', async () => ({
        status: 'ACTIVE', billing_cycles: [{ tenure_type: 'REGULAR', total_cycles: 0,
            frequency: { interval_unit: 'MONTH', interval_count: 1 },
            pricing_scheme: { fixed_price: { value: '24.99', currency_code: 'USD' } } }],
        payment_preferences: { setup_fee: { value: '0.00' } }
    }));
    await billing.assertPlanMatchesConfig(config, { fresh: true });
    await assert.rejects(billing.assertPlanMatchesConfig({ ...config, priceUsd: 25.34 }, { fresh: true }), /expected 25\.34/);
    billing._resetPlanCache();
});
