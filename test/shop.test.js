const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const shop = require('../server/services/shop');

const settingsWith = (overrides = {}) => shop.normalizeShopSettings({
    enabled: true,
    deliveryOptions: [
        { key: 'pickup', enabled: true, fee: 0 },
        { key: 'knutsford', enabled: true, fee: 1000 },
        { key: 'zipmail', enabled: true, fee: 900, freeOver: 20000 },
        { key: 'international', enabled: true, fee: 9500 }
    ],
    ...overrides
});

const product = (extra = {}) => ({
    id: '11111111-1111-4111-8111-111111111111', name: 'Edge Control', price: 1800, active: true,
    track_inventory: true, stock_quantity: 5, variants: [], images: [], max_per_order: 0, pickup_only: false, ...extra
});

test('the shop is off by default and turning it on needs a delivery option', () => {
    const defaults = shop.normalizeShopSettings({});
    assert.equal(defaults.enabled, false);
    assert.equal(shop.readShopSettings({}).enabled, false);
    assert.ok(defaults.deliveryOptions.find((d) => d.key === 'pickup').enabled);
    assert.throws(() => shop.normalizeShopSettings({ enabled: true, deliveryOptions: [{ key: 'pickup', enabled: false }] }), /at least one way/);
});

test('Jamaican delivery presets are available with business-set prices', () => {
    const keys = shop.DELIVERY_PRESETS.map((d) => d.key);
    for (const key of ['pickup', 'local_delivery', 'knutsford', 'bearer', 'zipmail', 'jamaica_post', 'tara', 'international']) assert.ok(keys.includes(key), key);
    assert.equal(shop.PARISHES.length, 14);
    const settings = settingsWith();
    assert.equal(settings.deliveryOptions.find((d) => d.key === 'knutsford').fee, 1000);
    assert.equal(settings.deliveryOptions.find((d) => d.key === 'knutsford').kind, 'station');
    assert.equal(settings.deliveryOptions.find((d) => d.key === 'bearer').enabled, false, 'untouched presets stay off');
    const custom = shop.normalizeShopSettings({ deliveryOptions: [{ label: 'Weekend drop-off', kind: 'address', enabled: true, fee: 1500 }] });
    const option = custom.deliveryOptions.find((d) => d.custom);
    assert.match(option.key, /^custom_/);
    assert.equal(option.fee, 1500);
    assert.throws(() => shop.normalizeShopSettings({ orderEmail: 'not-an-email' }), /valid email/);
    assert.deepEqual(shop.normalizeShopSettings({ paymentMethods: ['lynk', 'bitcoin', 'cash_on_pickup'] }).paymentMethods, ['lynk', 'cash_on_pickup']);
});

test('cash options only apply to the matching delivery kind', () => {
    const settings = settingsWith({ paymentMethods: ['cash_on_pickup', 'cash_on_delivery'] });
    assert.deepEqual(shop.availablePaymentMethods({}, settings, 'pickup').map((m) => m.key), ['cash_on_pickup']);
    assert.deepEqual(shop.availablePaymentMethods({}, settings, 'station').map((m) => m.key), ['cash_on_delivery']);
    assert.deepEqual(shop.availablePaymentMethods({}, settings, 'address').map((m) => m.key), ['cash_on_delivery']);
});

test('products are validated: safe images only, variants and stock', () => {
    const p = shop.normalizeProduct({
        name: '  Body Wave Bundle ', price: '12000', compare_at_price: 15000,
        images: ['javascript:alert(1)', '/media/0f8fad5b-d9cb-469f-a165-70867728950e', 'http://insecure.example/x.jpg', 'https://cdn.example.com/a.jpg'],
        variant_label: 'Length', variants: [{ label: '18 inch', price: 12000, stock: 3 }, { label: '18 inch', stock: 9 }, { label: '22 inch', price: '', stock: 2 }]
    });
    assert.equal(p.name, 'Body Wave Bundle');
    assert.deepEqual(p.images, ['/media/0f8fad5b-d9cb-469f-a165-70867728950e', 'https://cdn.example.com/a.jpg']);
    assert.equal(p.variants.length, 2, 'duplicate option labels are dropped');
    assert.equal(p.variants[1].price, null, 'blank option price uses the product price');
    assert.equal(p.stock_quantity, null, 'stock lives on the options');
    assert.equal(shop.totalStock({ ...p, track_inventory: true }), 5);
    assert.equal(shop.normalizeProduct({ name: 'X', price: 100, compare_at_price: 50 }).compare_at_price, null, 'a was-price must be higher');
    assert.throws(() => shop.normalizeProduct({ price: 10 }), /name/);
});

test('cart pricing merges lines, enforces stock and applies delivery rules', () => {
    const settings = settingsWith({ freeDeliveryOver: 0 });
    const map = new Map([[product().id, product()]]);
    const quote = shop.priceCart([{ product_id: product().id, quantity: 2 }, { product_id: product().id, quantity: 1 }], map, settings, 'knutsford');
    assert.equal(quote.lines.length, 1);
    assert.equal(quote.lines[0].quantity, 3);
    assert.equal(quote.subtotal, 5400);
    assert.equal(quote.deliveryFee, 1000);
    assert.equal(quote.total, 6400);
    assert.throws(() => shop.priceCart([{ product_id: product().id, quantity: 6 }], map, settings, 'pickup'), /Only 5/);
    const soldOut = new Map([[product().id, product({ stock_quantity: 0 })]]);
    assert.throws(() => shop.priceCart([{ product_id: product().id, quantity: 1 }], soldOut, settings, 'pickup'), /sold out/);
    assert.throws(() => shop.priceCart([{ product_id: product().id, quantity: 1 }], map, settings, 'bearer'), /Choose how/, 'disabled options are refused');
    assert.throws(() => shop.priceCart([], map, settings, 'pickup'), /empty/);
});

test('free delivery thresholds never apply to international shipping', () => {
    const settings = settingsWith({ freeDeliveryOver: 5000 });
    const map = new Map([[product().id, product({ price: 6000 })]]);
    assert.equal(shop.priceCart([{ product_id: product().id, quantity: 1 }], map, settings, 'knutsford').deliveryFee, 0);
    assert.equal(shop.priceCart([{ product_id: product().id, quantity: 1 }], map, settings, 'international').deliveryFee, 9500);
    const perOption = settingsWith({ freeDeliveryOver: 0 });
    assert.equal(shop.priceCart([{ product_id: product().id, quantity: 4 }], map, perOption, 'zipmail').deliveryFee, 0, 'per-option free-over');
});

test('pickup-only products restrict delivery to pickup', () => {
    const settings = settingsWith();
    const map = new Map([[product().id, product({ pickup_only: true })]]);
    assert.throws(() => shop.priceCart([{ product_id: product().id, quantity: 1 }], map, settings, 'knutsford'), /pickup only/);
    const quote = shop.priceCart([{ product_id: product().id, quantity: 1 }], map, settings, 'pickup');
    assert.deepEqual(quote.deliveryOptions.map((d) => d.kind), ['pickup']);
});

test('variant prices and option requirements', () => {
    const p = product({ variant_label: 'Length', stock_quantity: null, variants: [{ id: 'aaaaaa1111', label: '18 inch', price: null, stock: 2 }, { id: 'bbbbbb2222', label: '22 inch', price: 15500, stock: 1 }] });
    const map = new Map([[p.id, p]]);
    const settings = settingsWith();
    const quote = shop.priceCart([{ product_id: p.id, variant_id: 'bbbbbb2222', quantity: 1 }], map, settings, 'pickup');
    assert.equal(quote.subtotal, 15500);
    assert.equal(quote.lines[0].variant_label, 'Length: 22 inch');
    assert.throws(() => shop.priceCart([{ product_id: p.id, quantity: 1 }], map, settings, 'pickup'), /length/);
    assert.throws(() => shop.priceCart([{ product_id: p.id, variant_id: 'bbbbbb2222', quantity: 2 }], map, settings, 'pickup'), /Only 1/);
});

test('order status transitions only move forward', () => {
    assert.deepEqual(shop.TRANSITIONS.completed, []);
    assert.deepEqual(shop.TRANSITIONS.cancelled, []);
    assert.ok(!shop.TRANSITIONS.pending_payment.includes('shipped'), 'unpaid online orders can’t be shipped');
    assert.ok(shop.TRANSITIONS.confirmed.includes('ready_for_pickup'));
    for (const [from, list] of Object.entries(shop.TRANSITIONS)) {
        assert.ok(shop.ORDER_STATUSES[from]);
        list.forEach((to) => assert.ok(shop.ORDER_STATUSES[to], `${from} → ${to}`));
    }
});

test('order tracking links are signed for one order', () => {
    const order = { id: 'ca78fc34-cf56-4256-adb6-3d8decd108f6', tenant_id: '50cf8fc2-d9f8-4337-8bd4-6161d02cd080' };
    const token = shop.orderToken(order);
    assert.deepEqual(shop.verifyOrderToken(token), { orderId: order.id, tenantId: order.tenant_id });
    assert.throws(() => shop.verifyOrderToken(token.slice(0, -2) + 'xx'));
    assert.throws(() => shop.verifyOrderToken('x'.repeat(3000)), /not valid/);
    assert.match(shop.trackUrl(order, 'blush-braids'), /\/blush-braids\/order#t=/);
});

test('shop is wired into the app, website, dashboard and landing page', () => {
    assert.match(read('server/app.js'), /app\.use\('\/api\/v1\/shop',\s+shopRoutes\)/);
    assert.match(read('server/app.js'), /home\|about\|gallery\|book\|shop\|order/, 'tenant websites must serve /:slug/shop and /:slug/order');
    assert.match(read('server/app.js'), /startShopJobs\(\)/);
    const db = read('server/db/connection.js');
    for (const table of ['products', 'shop_orders', 'shop_order_items', 'shop_order_events']) assert.match(db, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
    assert.match(db, /shop_settings JSONB/);
    const notifications = read('server/services/notifications.js');
    assert.match(notifications, /shop_order/);
    assert.match(notifications, /shop_stock/);
    const email = read('server/services/email.js');
    assert.match(email, /sendShopOrderPlacedEmails/);
    assert.match(email, /please fulfil/);
    const site = read('frontend/src/site/TenantWebsite.jsx');
    assert.match(site, /tenant\.shop\?\.enabled/);
    assert.match(read('frontend/src/pages/DemoSite/DemoSite.jsx'), /demoShopData/);

    const admin = read('admin/shop.html');
    assert.doesNotMatch(admin, /\son[a-z]+=/i, 'no inline handlers (CSP)');
    assert.match(admin, /id="set_enabled"/);
    assert.match(admin, /id="productPhotoInput"/);
    assert.match(read('admin/js/admin.js'), /'shop\.html': 'bag'/);
    assert.match(read('public/icons/ui.svg'), /id="bag"/);

    const home = read('public/index.html');
    const shopGuide = read('public/guides/shop.html');
    const templates = read('public/guides/templates.html');
    assert.match(home, /href="\/guides\/shop"/);
    assert.match(shopGuide, /id="online-shop"/);
    assert.match(templates, /id="spaceShop"/);
    assert.match(shopGuide, /\/demo\/hairdresser\/shop\?shop=1/);
    assert.match(shopGuide, /Knutsford Express/);
    for (const page of [home, shopGuide, templates]) assert.doesNotMatch(page, /onclick=/i);
    for (const image of (home + shopGuide + templates).matchAll(/src="(\/images\/shop\/[^"]+)"/g)) {
        assert.ok(fs.existsSync(path.join(root, 'public', image[1])), `${image[1]} exists`);
    }
    assert.match(read('public/js/marketing.js'), /initShopShowcase/);
    assert.match(read('public/faq.html'), /Can I sell products on my website\?/);
});
