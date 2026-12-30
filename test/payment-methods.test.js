const test = require('node:test');
const assert = require('node:assert/strict');
const {
    GATEWAYS, MODERN_GATEWAY_KEYS, PAYMENT_MODES, normalizeGatewaySettings, publicGatewaySummary,
    checkoutMethodsFor, normalizeCheckoutMethods, gatewayCatalog, receiptCurrency
} = require('../server/services/paymentGateways');
const shop = require('../server/services/shop');

test('the new international methods are wired in everywhere a payment method is accepted', () => {
    for (const key of ['zelle', 'cashapp', 'venmo', 'wise', 'remittance']) {
        assert.equal(GATEWAYS[key].kind, 'receipt', key);
        assert.ok(MODERN_GATEWAY_KEYS.includes(key), key);
        assert.ok(PAYMENT_MODES.includes(key), key);
    }
});

test('each method checks and tidies the details the business enters', () => {
    const saved = normalizeGatewaySettings({
        zelle: { enabled: true, handle: '1 (305) 555-0101', accountName: 'Jane Brown' },
        cashapp: { enabled: true, handle: 'StepToIt' },
        venmo: { enabled: true, handle: 'step-to-it' },
        wise: { enabled: true, handle: 'https://wise.com/pay/business/steptoit' },
        remittance: { enabled: true, handle: '  Dermain   Forbes ', location: 'Jamaica, St. Ann', currency: 'jmd' }
    });
    assert.equal(saved.zelle.handle, '+1 305-555-0101');
    assert.equal(normalizeGatewaySettings({ zelle: { handle: 'Pay@Business.COM' } }).zelle.handle, 'pay@business.com');
    assert.equal(saved.cashapp.handle, '$StepToIt');
    assert.equal(saved.venmo.handle, '@step-to-it');
    assert.equal(saved.wise.handle, 'https://wise.com/pay/business/steptoit');
    assert.equal(saved.remittance.handle, 'Dermain Forbes');
    assert.equal(saved.remittance.currency, 'JMD');
    assert.equal(normalizeGatewaySettings({ remittance: { handle: 'Jane Brown' } }).remittance.currency, 'USD');

    const refuse = (input, pattern) => assert.throws(() => normalizeGatewaySettings(input), pattern);
    refuse({ zelle: { handle: '555-0101' } }, /Zelle: enter the email address or US mobile number/);
    refuse({ zelle: { enabled: true } }, /Zelle: add your Zelle email or US mobile number/);
    refuse({ cashapp: { handle: '$9lives' } }, /Cash App: enter your \$Cashtag/);
    refuse({ venmo: { handle: 'ab' } }, /Venmo/);
    refuse({ wise: { handle: 'https://evil.example/wise.com' } }, /Wise: paste the payment link/);
    refuse({ wise: { handle: 'http://wise.com/pay/me/x' } }, /Wise/);
    refuse({ remittance: { handle: '<script>' } }, /full name/);
    refuse({ remittance: { enabled: true, handle: 'Jane Brown' } }, /where you collect/);
    refuse({ remittance: { handle: 'Jane Brown', currency: 'EUR' } }, /USD or JMD/);
    // The settings form sends a blank currency for methods that never had one saved: saving still works.
    const blank = { enabled: false, handle: '', accountName: '', location: '', currency: '', instructions: '' };
    assert.equal(normalizeGatewaySettings({ remittance: blank }).remittance.currency, 'USD');
    assert.equal(normalizeGatewaySettings({ remittance: blank }, { remittance: { currency: 'JMD' } }).remittance.currency, 'JMD');
    assert.equal(normalizeGatewaySettings({ fygaro: { enabled: false, link: '', currency: '' } }).fygaro.currency, 'JMD');
    // Lynk keeps working as before.
    assert.equal(normalizeGatewaySettings({ lynk: { enabled: true, handle: 'mybiz' } }).lynk.handle, '@mybiz');
});

test('customers see what they need to pay, with app links filled in where the app allows', () => {
    const tenant = { payment_settings: { gateways: normalizeGatewaySettings({
        venmo: { enabled: true, handle: '@StepToIt' },
        cashapp: { enabled: true, handle: '$StepToIt', accountName: 'Step to It' },
        zelle: { enabled: true, handle: 'pay@business.com', accountName: 'Business Ltd', instructions: 'Add your name in the memo.' },
        remittance: { enabled: true, handle: 'Jane Brown', location: 'Kingston', currency: 'JMD' }
    }) } };
    const summary = publicGatewaySummary(tenant);
    assert.equal(summary.venmo.payLink, 'https://venmo.com/StepToIt');
    assert.deepEqual(summary.venmo.payLinkParams, { fixed: { txn: 'pay' }, amount: 'amount', note: 'note' });
    assert.equal(summary.cashapp.payLink, 'https://cash.app/$StepToIt');
    assert.equal(summary.zelle.payLink, undefined);
    assert.equal(summary.zelle.currency, 'USD');
    assert.equal(summary.zelle.instructions, 'Add your name in the memo.');
    assert.equal(summary.remittance.currency, 'JMD');
    assert.equal(summary.remittance.location, 'Kingston');
    assert.equal(summary.wise.enabled, false);
    assert.equal(summary.wise.handle, undefined);
    assert.equal(receiptCurrency(GATEWAYS.lynk), 'JMD');
    assert.equal(receiptCurrency(GATEWAYS.manual), null);
});

test('the business picks which methods customers can choose; old single-method setups keep working', () => {
    const gateways = normalizeGatewaySettings({
        zelle: { enabled: true, handle: 'pay@business.com' },
        venmo: { enabled: true, handle: '@business' },
        cashapp: { enabled: false, handle: '$business' }
    });
    const tenant = { default_payment_mode: 'venmo', manual_payment_enabled: true, payment_settings: { gateways, checkout_methods: ['zelle', 'cashapp', 'manual', 'venmo'] } };
    assert.deepEqual(checkoutMethodsFor(tenant, { payment_mode: 'tenant_default' }), ['venmo', 'zelle', 'manual']);
    assert.deepEqual(checkoutMethodsFor(tenant, { payment_mode: 'zelle' }), ['zelle']);
    assert.deepEqual(checkoutMethodsFor(tenant, { payment_mode: 'cashapp' }), []);
    assert.deepEqual(checkoutMethodsFor(tenant, { payment_mode: 'none' }), []);
    // No list saved yet: just the default method, as before.
    assert.deepEqual(checkoutMethodsFor({ ...tenant, payment_settings: { gateways } }, {}), ['venmo']);
    assert.deepEqual(checkoutMethodsFor({ default_payment_mode: 'none' }, {}), []);
    assert.deepEqual(normalizeCheckoutMethods(['zelle', 'zelle', 'bogus', 'none', 7, 'manual']), ['zelle', 'manual']);
    assert.deepEqual(normalizeCheckoutMethods('zelle'), []);
});

test('the settings catalog describes every method without leaking code', () => {
    const catalog = gatewayCatalog();
    const zelle = catalog.find((g) => g.key === 'zelle');
    assert.equal(zelle.recipient.label, 'Zelle email or US mobile number');
    assert.equal(zelle.currency, 'USD');
    assert.ok(zelle.steps.length >= 2);
    assert.deepEqual(catalog.find((g) => g.key === 'remittance').currencies, ['USD', 'JMD']);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(catalog)));
    assert.ok(!JSON.stringify(catalog).includes('=>'));
});

test('the shop can offer the new methods with their payment details', () => {
    const tenant = { payment_settings: {
        gateways: normalizeGatewaySettings({ zelle: { enabled: true, handle: 'pay@business.com' }, cashapp: { enabled: true, handle: '$biz' } }),
        shop: { enabled: true, paymentMethods: ['zelle', 'cashapp', 'cash_on_pickup'] }
    } };
    const settings = shop.normalizeShopSettings({ paymentMethods: ['zelle', 'cashapp', 'cash_on_pickup'] });
    const methods = shop.availablePaymentMethods(tenant, settings, 'pickup');
    const zelle = methods.find((m) => m.key === 'zelle');
    assert.equal(zelle.handle, 'pay@business.com');
    assert.equal(zelle.currency, 'USD');
    assert.equal(methods.find((m) => m.key === 'cashapp').payLink, 'https://cash.app/$biz');
    assert.equal(shop.paymentLabel('remittance'), 'Western Union / MoneyGram');
});

test('pay on site needs no details, is offered for bookings and kept out of the shop', () => {
    const { isGatewayEnabled, isOnSiteGateway } = require('../server/services/paymentGateways');
    const saved = normalizeGatewaySettings({ on_site: { enabled: true, instructions: 'Cash (J$ or US$) at the desk.' } });
    assert.deepEqual(saved.on_site, { enabled: true, instructions: 'Cash (J$ or US$) at the desk.' });
    const tenant = { default_payment_mode: 'on_site', payment_settings: { gateways: saved, shop: {} } };
    assert.equal(isGatewayEnabled(tenant, 'on_site'), true);
    assert.equal(isGatewayEnabled({ payment_settings: { gateways: { on_site: { enabled: false } } } }, 'on_site'), false);
    assert.equal(isOnSiteGateway('on_site'), true);
    assert.equal(isOnSiteGateway('zelle'), false);
    assert.deepEqual(checkoutMethodsFor(tenant, {}), ['on_site']);
    assert.equal(publicGatewaySummary(tenant).on_site.kind, 'offline');
    assert.equal(gatewayCatalog().find((g) => g.key === 'on_site').bookingOnly, true);
    const settings = shop.normalizeShopSettings({ paymentMethods: ['on_site', 'cash_on_pickup'] });
    assert.deepEqual(settings.paymentMethods, ['cash_on_pickup']);
    assert.deepEqual(shop.availablePaymentMethods(tenant, { ...settings, paymentMethods: ['on_site'] }, 'pickup'), []);
});
