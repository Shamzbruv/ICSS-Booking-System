const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const pricing = require('../server/services/partyPricing');

const tiers = [
    { from: 1, to: 3, price: 25, per: 'person' },
    { from: 4, to: 6, price: 20, per: 'person' },
    { from: 7, to: 10, price: 150, per: 'group' }
];

test('currency is JMD or USD; anything else is refused', () => {
    assert.equal(pricing.normalizeCurrency('usd'), 'USD');
    assert.equal(pricing.normalizeCurrency(''), 'JMD');
    assert.equal(pricing.normalizeCurrency(undefined, 'USD'), 'USD');
    assert.throws(() => pricing.normalizeCurrency('EUR'), { status: 400 });
    assert.throws(() => pricing.normalizeCurrency('<b>'), { status: 400 });
    assert.equal(pricing.formatMoney(5000, 'JMD'), 'J$5,000');
    assert.equal(pricing.formatMoney(12.5, 'USD'), 'US$12.50');
});

test('group pricing rules are validated, sorted and given their range', () => {
    assert.equal(pricing.normalizePricingRules(null), null);
    assert.equal(pricing.normalizePricingRules({ enabled: false, tiers }), null);
    const rules = pricing.normalizePricingRules({ unit: ' Passengers ', tiers: [...tiers].reverse() });
    assert.deepEqual(rules, { type: 'party', unit: 'passengers', min: 1, max: 10, tiers });
    assert.deepEqual(pricing.normalizePricingRules(JSON.stringify({ tiers })).tiers, tiers);

    const bad = [
        [{ tiers: [] }, /at least one/],
        [{ tiers: [{ from: 1, to: 3, price: 25, per: 'person' }, { from: 3, to: 5, price: 20, per: 'person' }] }, /overlap/],
        [{ tiers: [{ from: 1, to: 3, price: 25, per: 'person' }, { from: 5, to: 6, price: 20, per: 'person' }] }, /gap after 3/],
        [{ tiers: [{ from: 0, to: 3, price: 25, per: 'person' }] }, /between 1 and/],
        [{ tiers: [{ from: 4, to: 2, price: 25, per: 'person' }] }, /"to"/],
        [{ tiers: [{ from: 1, to: 3, price: -1, per: 'person' }] }, /price/],
        [{ tiers: [{ from: 1, to: 3, price: 25, per: 'each' }] }, /per person/],
        [{ tiers: [{ from: 1, to: 1000, price: 25, per: 'person' }] }, /up to 500/],
        [{ unit: '<script>', tiers }, /word or two/],
        [{ tiers: Array.from({ length: 11 }, (_, i) => ({ from: i + 1, to: i + 1, price: 1, per: 'person' })) }, /at most 10/],
        ['{nope', /could not be read/]
    ];
    for (const [input, message] of bad) assert.throws(() => pricing.normalizePricingRules(input), (err) => err.status === 400 && message.test(err.message), JSON.stringify(input));
});

test('quotes: per person, group rate, flat price and out-of-range sizes', () => {
    const service = { price: 25, currency: 'USD', pricing_rules: pricing.normalizePricingRules({ unit: 'passengers', tiers }) };
    assert.equal(pricing.quoteServicePrice(service, 2).total, 50);
    assert.equal(pricing.quoteServicePrice(service, 4).total, 80);
    assert.equal(pricing.quoteServicePrice(service, 4).note, '4 passengers × US$20');
    assert.equal(pricing.quoteServicePrice(service, 9).total, 150);
    assert.equal(pricing.quoteServicePrice(service, 9).note, '9 passengers · group rate');
    for (const size of [0, 11, 3.5, null, 'x']) assert.throws(() => pricing.quoteServicePrice(service, size), { status: 400 });
    assert.deepEqual(pricing.quoteServicePrice({ price: '5000', currency: 'JMD' }, 7), { total: 5000, currency: 'JMD', partySize: null, unitPrice: null, per: null, unit: null, note: null });
});

test('the booking page works out the same price as the server for every party size', async () => {
    const client = await import(pathToFileURL(path.join(__dirname, '../frontend/src/utils/servicePricing.js')).href);
    const services = [
        { price: 25, currency: 'USD', pricing_rules: pricing.normalizePricingRules({ unit: 'passengers', tiers }) },
        { price: 3000, currency: 'JMD', pricing_rules: pricing.normalizePricingRules({ unit: 'guests', tiers: [{ from: 2, to: 2, price: 3333.33, per: 'person' }, { from: 3, to: 40, price: 1999.99, per: 'person' }] }) },
        { price: 4500, currency: 'JMD' }
    ];
    for (const service of services) {
        for (let size = 0; size <= 42; size++) {
            let server = null;
            try { server = pricing.quoteServicePrice(service, size); } catch { server = null; }
            const browser = client.quoteServicePrice(service, size);
            if (!server) { assert.equal(browser, null, `size ${size}`); continue; }
            assert.equal(browser.total, server.total, `size ${size}`);
            assert.equal(browser.note, server.note, `size ${size}`);
        }
    }
    assert.equal(client.formatMoney(7850, 'JMD'), pricing.formatMoney(7850, 'JMD'));
    assert.equal(client.servicePriceLabel(services[0]), 'From US$25');
    assert.equal(client.servicePriceLabel({ ...services[0], pricing_rules: { ...services[0].pricing_rules, tiers: tiers.slice(0, 2), max: 6 } }), 'From US$20 / passenger');
    assert.equal(client.servicePriceLabel(services[2]), 'J$4,500');
    assert.equal(client.servicePriceLabel({ price: 0 }), 'Free');
    assert.deepEqual(client.tierLines(services[0]), ['1–3 passengers: US$25 per passenger', '4–6 passengers: US$20 per passenger', '7–10 passengers: US$150 for the group']);
});

test('payment links carry the currency they charge in; Lynk is always J$', () => {
    const { normalizeGatewaySettings, publicGatewaySummary } = require('../server/services/paymentGateways');
    const settings = normalizeGatewaySettings({ fygaro: { enabled: true, link: 'https://fygaro.com/en/pb/x', currency: 'usd' }, easypay: { enabled: false } }, {});
    assert.equal(settings.fygaro.currency, 'USD');
    assert.equal(settings.easypay.currency, 'JMD');
    assert.throws(() => normalizeGatewaySettings({ fygaro: { currency: 'EUR' } }, {}), /JMD or USD/);
    const summary = publicGatewaySummary({ payment_settings: { gateways: { ...settings, lynk: { enabled: true, handle: '@shop' } } } });
    assert.equal(summary.fygaro.currency, 'USD');
    assert.equal(summary.lynk.currency, 'JMD');
});
