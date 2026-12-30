/**
 * Online Shop — products, delivery options and orders for every business.
 *
 * A hair stylist can sell hair, a barber can sell beard oil, a spa can sell
 * gift sets. Each business:
 *   - lists products (photos, options such as length or size, stock levels),
 *   - chooses how customers receive them: in-store pickup and the delivery
 *     services Jamaicans already use (Knutsford Express, a bearer, ZipMail,
 *     Jamaica Post, Tara Courier, their own rider, DHL/FedEx), each with its
 *     own price, and
 *   - accepts payment through the same gateways as bookings, plus cash on
 *     pickup or delivery when they allow it.
 *
 * Settings live in tenants.shop_settings (JSONB). Orders live in shop_orders,
 * shop_order_items and shop_order_events.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { GATEWAYS, isGatewayEnabled, receiptDetails, receiptCurrency } = require('./paymentGateways');
const { getJmdPerUsdRate } = require('./currencyConversion');

const PARISHES = [
    'Kingston', 'St. Andrew', 'St. Catherine', 'Clarendon', 'Manchester', 'St. Elizabeth', 'Westmoreland',
    'Hanover', 'St. James', 'Trelawny', 'St. Ann', 'St. Mary', 'Portland', 'St. Thomas'
];

/**
 * Collection styles decide what the customer must tell us at checkout:
 *   pickup   — nothing; they collect from the business
 *   address  — full delivery address and parish
 *   station  — the depot / bus park / office where they will collect it
 */
const DELIVERY_PRESETS = [
    { key: 'pickup', label: 'In-store pickup', kind: 'pickup', fee: 0, eta: 'Ready in 1–2 business days', description: 'Collect your order from us.', enabled: true },
    { key: 'local_delivery', label: 'Local delivery (our rider)', kind: 'address', fee: 800, eta: 'Same or next day', description: 'We bring it to your door in our delivery area.', enabled: false },
    { key: 'knutsford', label: 'Knutsford Express', kind: 'station', fee: 1000, eta: '1–2 business days', description: 'Collect at the Knutsford Express office you choose. Bring your ID.', enabled: false, stationLabel: 'Knutsford Express office to collect from' },
    { key: 'bearer', label: 'Bearer (bus / route taxi)', kind: 'station', fee: 700, eta: 'Same or next day', description: 'We send it with a bus or taxi bearer. Collect it at the agreed bus park or stop.', enabled: false, stationLabel: 'Bus park, stop or meeting point' },
    { key: 'zipmail', label: 'ZipMail (Jamaica Post courier)', kind: 'address', fee: 900, eta: '1–3 business days', description: 'Jamaica Post’s express courier to your address.', enabled: false },
    { key: 'jamaica_post', label: 'Jamaica Post (regular parcel)', kind: 'address', fee: 500, eta: '3–7 business days', description: 'Standard parcel post. The most affordable option island-wide.', enabled: false },
    { key: 'tara', label: 'Tara Courier', kind: 'address', fee: 1200, eta: '1–2 business days', description: 'Door-to-door courier island-wide.', enabled: false },
    { key: 'international', label: 'International shipping (DHL / FedEx)', kind: 'address', fee: 9500, eta: '3–7 business days', description: 'Shipped overseas by DHL or FedEx. Duties may apply on arrival.', enabled: false, international: true }
];
const PRESET_KEYS = DELIVERY_PRESETS.map((d) => d.key);
const DELIVERY_KINDS = ['pickup', 'address', 'station'];

/** Extra ways to pay that only make sense for products. */
const OFFLINE_METHODS = {
    cash_on_pickup: { key: 'cash_on_pickup', label: 'Pay when you collect', kind: 'offline', appliesTo: ['pickup'] },
    cash_on_delivery: { key: 'cash_on_delivery', label: 'Cash on delivery', kind: 'offline', appliesTo: ['address', 'station'] }
};

const ORDER_STATUSES = {
    pending_payment: { label: 'Awaiting payment', open: true },
    payment_review: { label: 'Payment to verify', open: true },
    confirmed: { label: 'To fulfil', open: true },
    processing: { label: 'Packing', open: true },
    ready_for_pickup: { label: 'Ready for pickup', open: true },
    shipped: { label: 'Sent / out for delivery', open: true },
    completed: { label: 'Completed', open: false },
    cancelled: { label: 'Cancelled', open: false }
};

// What the business can move an order to from each status.
const TRANSITIONS = {
    pending_payment: ['confirmed', 'cancelled'],
    payment_review: ['confirmed', 'cancelled'],
    confirmed: ['processing', 'ready_for_pickup', 'shipped', 'completed', 'cancelled'],
    processing: ['ready_for_pickup', 'shipped', 'completed', 'cancelled'],
    ready_for_pickup: ['completed', 'cancelled'],
    shipped: ['completed', 'cancelled'],
    completed: [],
    cancelled: []
};

const DEFAULT_SETTINGS = {
    enabled: false,
    title: 'Shop',
    intro: '',
    currency: 'JMD',
    paymentMethods: [],            // gateway keys + offline method keys the business accepts for products
    deliveryOptions: DELIVERY_PRESETS.map((d) => ({ ...d })),
    pickup: { address: '', hours: '', instructions: '' },
    freeDeliveryOver: 0,           // 0 = off
    minOrder: 0,
    holdUnpaidHours: 48,           // auto-cancel unpaid link payments after this many hours (0 = never)
    lowStockAlert: true,
    showOnHome: true,              // "From our shop" strip on the website's home page
    policies: { returns: '', notes: '' },
    orderEmail: ''                 // optional extra inbox for order alerts
};

const clean = (value, max = 200) => String(value ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanMultiline = (value, max = 1000) => String(value ?? '').replace(/[\u0000-\u0009\u000b-\u001f<>]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const money = (value, max = 100000000) => {
    const n = Math.round(Number(value) * 100) / 100;
    return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
};
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function badRequest(message) {
    const err = new Error(message);
    err.status = 400;
    return err;
}

function slugKey(label) {
    return 'custom_' + clean(label, 40).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30);
}

function normalizeDeliveryOption(raw, preset) {
    const base = preset || {};
    const kind = DELIVERY_KINDS.includes(raw.kind) ? raw.kind : (base.kind || 'address');
    const label = clean(raw.label ?? base.label, 60) || base.label;
    if (!label) throw badRequest('Every delivery option needs a name.');
    const option = {
        key: preset ? preset.key : (/^custom_[a-z0-9_]{1,30}$/.test(raw.key || '') ? raw.key : slugKey(label)),
        label,
        kind,
        enabled: raw.enabled === undefined ? Boolean(base.enabled) : Boolean(raw.enabled),
        fee: money(raw.fee ?? base.fee, 10000000),
        eta: clean(raw.eta ?? base.eta, 60),
        description: clean(raw.description ?? base.description, 240),
        freeOver: money(raw.freeOver ?? 0, 100000000),
        international: Boolean(raw.international ?? base.international),
        custom: !preset
    };
    if (kind === 'station') option.stationLabel = clean(raw.stationLabel ?? base.stationLabel, 60) || 'Where you will collect it';
    if (Array.isArray(raw.parishes)) {
        const allowed = raw.parishes.filter((p) => PARISHES.includes(p));
        if (allowed.length && allowed.length < PARISHES.length) option.parishes = allowed;
    }
    return option;
}

/** Validate and normalise the settings the business saves. */
function normalizeShopSettings(input = {}, existing = {}) {
    const merged = { ...DEFAULT_SETTINGS, ...existing, ...input };
    const settings = {
        enabled: Boolean(merged.enabled),
        title: clean(merged.title, 40) || 'Shop',
        intro: cleanMultiline(merged.intro, 400),
        currency: /^[A-Z]{3}$/.test(String(merged.currency || '').toUpperCase()) ? String(merged.currency).toUpperCase() : 'JMD',
        paymentMethods: [],
        deliveryOptions: [],
        pickup: {
            address: clean(merged.pickup?.address, 200),
            hours: clean(merged.pickup?.hours, 120),
            instructions: clean(merged.pickup?.instructions, 300)
        },
        freeDeliveryOver: money(merged.freeDeliveryOver),
        minOrder: money(merged.minOrder),
        holdUnpaidHours: Math.min(336, Math.max(0, Math.round(Number(merged.holdUnpaidHours) || 0))),
        lowStockAlert: merged.lowStockAlert !== false,
        showOnHome: merged.showOnHome !== false,
        policies: { returns: cleanMultiline(merged.policies?.returns, 1500), notes: cleanMultiline(merged.policies?.notes, 600) },
        orderEmail: ''
    };
    const email = clean(merged.orderEmail, 254).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter a valid email address for order alerts.');
    settings.orderEmail = email;

    // Booking-only methods (Pay on site) stay out: the shop has its own cash on pickup / delivery.
    const validMethods = new Set([...Object.keys(GATEWAYS).filter((key) => !GATEWAYS[key].bookingOnly), ...Object.keys(OFFLINE_METHODS)]);
    const methods = Array.isArray(merged.paymentMethods) ? merged.paymentMethods : [];
    settings.paymentMethods = [...new Set(methods.filter((m) => validMethods.has(m)))];

    const incoming = Array.isArray(merged.deliveryOptions) ? merged.deliveryOptions.slice(0, 20) : [];
    const seen = new Set();
    for (const raw of incoming) {
        if (!raw || typeof raw !== 'object') continue;
        const preset = DELIVERY_PRESETS.find((p) => p.key === raw.key);
        const option = normalizeDeliveryOption(raw, preset);
        if (seen.has(option.key)) continue;
        seen.add(option.key);
        settings.deliveryOptions.push(option);
    }
    // Presets the business never touched keep their defaults (switched off).
    for (const preset of DELIVERY_PRESETS) {
        if (!seen.has(preset.key)) settings.deliveryOptions.push(normalizeDeliveryOption({}, { ...preset, enabled: incoming.length ? false : preset.enabled }));
    }
    if (settings.enabled && !settings.deliveryOptions.some((d) => d.enabled)) {
        throw badRequest('Switch on at least one way for customers to get their order (pickup or a delivery option).');
    }
    return settings;
}

function readShopSettings(tenant) {
    try { return normalizeShopSettings({}, tenant?.shop_settings || {}); }
    catch { return normalizeShopSettings({}, { ...(tenant?.shop_settings || {}), enabled: false }); }
}

/** Payment methods a customer may actually use right now for a given delivery kind. */
function availablePaymentMethods(tenant, settings, deliveryKind) {
    const out = [];
    for (const key of settings.paymentMethods) {
        if (OFFLINE_METHODS[key]) {
            if (!deliveryKind || OFFLINE_METHODS[key].appliesTo.includes(deliveryKind)) {
                out.push({ key, label: OFFLINE_METHODS[key].label, kind: 'offline' });
            }
            continue;
        }
        const gateway = GATEWAYS[key];
        if (!gateway || gateway.bookingOnly || !isGatewayEnabled(tenant, key)) continue;
        const entry = { key, label: gateway.label, kind: gateway.kind };
        if (key === 'manual') entry.instructions = tenant.bank_transfer_instructions || '';
        else {
            const config = tenant.payment_settings?.gateways?.[key] || {};
            if (config.instructions) entry.instructions = config.instructions;
            if (gateway.kind === 'receipt') {
                Object.assign(entry, receiptDetails(gateway, config));
                const currency = receiptCurrency(gateway, config);
                if (currency) entry.currency = currency;
            }
        }
        out.push(entry);
    }
    return out;
}

/** What the public website needs to render the shop. */
function publicShopSettings(tenant) {
    const settings = readShopSettings(tenant);
    return {
        enabled: settings.enabled,
        title: settings.title,
        intro: settings.intro,
        currency: settings.currency,
        freeDeliveryOver: settings.freeDeliveryOver,
        minOrder: settings.minOrder,
        pickup: settings.pickup,
        policies: settings.policies,
        showOnHome: settings.showOnHome,
        parishes: PARISHES,
        deliveryOptions: settings.deliveryOptions.filter((d) => d.enabled).map(({ custom, ...d }) => d),
        paymentMethods: availablePaymentMethods(tenant, settings, null),
        // For wallets that only move one currency (e.g. Zelle in US$ for a J$ shop).
        jmdPerUsd: getJmdPerUsdRate()
    };
}

// ── Products ─────────────────────────────────────────────────────────────────
function safeImageUrl(value) {
    const url = String(value || '').trim();
    if (/^\/media\/[0-9a-f-]{36}$/i.test(url)) return url;
    try { const parsed = new URL(url); return parsed.protocol === 'https:' ? parsed.toString().slice(0, 1000) : null; } catch { return null; }
}

function normalizeVariants(list, trackInventory) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const variants = [];
    for (const raw of list.slice(0, 40)) {
        if (!raw || typeof raw !== 'object') continue;
        const label = clean(raw.label, 60);
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        const id = /^[a-z0-9]{6,16}$/.test(raw.id || '') ? raw.id : crypto.randomBytes(5).toString('hex');
        const priceRaw = raw.price === '' || raw.price === null || raw.price === undefined ? null : money(raw.price);
        variants.push({
            id,
            label,
            price: priceRaw,
            stock: trackInventory ? Math.max(0, Math.min(1000000, Math.round(Number(raw.stock) || 0))) : null,
            sku: clean(raw.sku, 60)
        });
    }
    return variants;
}

/** Validate a product from the admin form. */
function normalizeProduct(input = {}) {
    const name = clean(input.name, 120);
    if (!name) throw badRequest('Give the product a name.');
    const price = money(input.price);
    const trackInventory = input.track_inventory !== false && input.track_inventory !== 'false';
    const images = (Array.isArray(input.images) ? input.images : []).map(safeImageUrl).filter(Boolean).slice(0, 8);
    const compareAt = input.compare_at_price === '' || input.compare_at_price == null ? null : money(input.compare_at_price);
    const variants = normalizeVariants(input.variants, trackInventory);
    return {
        name,
        description: cleanMultiline(input.description, 3000),
        category: clean(input.category, 60),
        price,
        compare_at_price: compareAt && compareAt > price ? compareAt : null,
        images,
        sku: clean(input.sku, 60),
        track_inventory: trackInventory,
        stock_quantity: trackInventory && !variants.length ? Math.max(0, Math.min(1000000, Math.round(Number(input.stock_quantity) || 0))) : null,
        low_stock_threshold: Math.max(0, Math.min(10000, Math.round(Number(input.low_stock_threshold ?? 3) || 0))),
        variant_label: clean(input.variant_label, 40) || (variants.length ? 'Option' : ''),
        variants,
        max_per_order: Math.max(0, Math.min(1000, Math.round(Number(input.max_per_order) || 0))),
        active: input.active !== false && input.active !== 'false',
        featured: input.featured === true || input.featured === 'true',
        pickup_only: input.pickup_only === true || input.pickup_only === 'true'
    };
}

/** Units the customer can still buy (null = unlimited). */
function availableStock(product, variantId) {
    if (!product.track_inventory) return null;
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variants.length) {
        const variant = variants.find((v) => v.id === variantId);
        return variant ? Math.max(0, Number(variant.stock) || 0) : 0;
    }
    return Math.max(0, Number(product.stock_quantity) || 0);
}

function totalStock(product) {
    if (!product.track_inventory) return null;
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variants.length) return variants.reduce((sum, v) => sum + Math.max(0, Number(v.stock) || 0), 0);
    return Math.max(0, Number(product.stock_quantity) || 0);
}

function publicProduct(product) {
    const variants = (Array.isArray(product.variants) ? product.variants : []).map((v) => ({
        id: v.id,
        label: v.label,
        price: v.price,
        inStock: product.track_inventory ? Number(v.stock) > 0 : true,
        stock: product.track_inventory && Number(v.stock) <= 5 ? Math.max(0, Number(v.stock)) : undefined
    }));
    const stock = totalStock(product);
    return {
        id: product.id,
        name: product.name,
        description: product.description || '',
        category: product.category || '',
        price: Number(product.price),
        compare_at_price: product.compare_at_price == null ? null : Number(product.compare_at_price),
        currency: product.currency || 'JMD',
        images: Array.isArray(product.images) ? product.images : [],
        variant_label: product.variant_label || '',
        variants,
        inStock: stock === null ? true : stock > 0,
        lowStock: stock !== null && stock > 0 && stock <= 5 ? stock : null,
        max_per_order: Number(product.max_per_order) || 0,
        featured: Boolean(product.featured),
        pickup_only: Boolean(product.pickup_only)
    };
}

// ── Pricing ──────────────────────────────────────────────────────────────────
/**
 * Price a cart against live products. Throws a 400/409 with a friendly message
 * when something is unavailable. products: Map(id → row).
 */
function priceCart(rawItems, products, settings, deliveryKey) {
    if (!Array.isArray(rawItems) || !rawItems.length) throw badRequest('Your cart is empty.');
    if (rawItems.length > 50) throw badRequest('Too many different items in one order.');
    const lines = [];
    const merged = new Map();
    for (const raw of rawItems) {
        const productId = String(raw?.product_id || '');
        const variantId = raw?.variant_id ? String(raw.variant_id) : null;
        const qty = Math.round(Number(raw?.quantity));
        if (!Number.isFinite(qty) || qty < 1 || qty > 1000) throw badRequest('Choose a valid quantity.');
        const key = `${productId}:${variantId || ''}`;
        merged.set(key, { productId, variantId, qty: (merged.get(key)?.qty || 0) + qty });
    }
    let subtotal = 0;
    let pickupOnly = false;
    for (const { productId, variantId, qty } of merged.values()) {
        const product = products.get(productId);
        if (!product || !product.active) {
            const err = new Error('One of the items in your cart is no longer available. Please remove it and try again.'); err.status = 409; throw err;
        }
        const variants = Array.isArray(product.variants) ? product.variants : [];
        let variant = null;
        if (variants.length) {
            variant = variants.find((v) => v.id === variantId);
            if (!variant) throw badRequest(`Choose ${product.variant_label ? product.variant_label.toLowerCase() : 'an option'} for ${product.name}.`);
        }
        if (product.max_per_order && qty > product.max_per_order) throw badRequest(`You can buy up to ${product.max_per_order} of ${product.name} per order.`);
        const stock = availableStock(product, variant?.id);
        if (stock !== null && qty > stock) {
            const err = new Error(stock === 0
                ? `${product.name}${variant ? ` (${variant.label})` : ''} just sold out.`
                : `Only ${stock} of ${product.name}${variant ? ` (${variant.label})` : ''} left.`);
            err.status = 409; throw err;
        }
        const unit = variant && variant.price != null ? Number(variant.price) : Number(product.price);
        const lineTotal = round2(unit * qty);
        subtotal = round2(subtotal + lineTotal);
        if (product.pickup_only) pickupOnly = true;
        lines.push({
            product_id: product.id,
            variant_id: variant?.id || null,
            name: product.name,
            variant_label: variant ? `${product.variant_label || 'Option'}: ${variant.label}` : null,
            sku: (variant?.sku || product.sku || '') || null,
            unit_price: round2(unit),
            quantity: qty,
            line_total: lineTotal,
            image_url: (Array.isArray(product.images) && product.images[0]) || null
        });
    }

    const options = settings.deliveryOptions.filter((d) => d.enabled && (!pickupOnly || d.kind === 'pickup'));
    let delivery = null;
    if (deliveryKey) {
        delivery = options.find((d) => d.key === deliveryKey);
        if (!delivery) {
            throw badRequest(pickupOnly && settings.deliveryOptions.some((d) => d.key === deliveryKey && d.enabled)
                ? 'Something in your cart is pickup only. Please choose pickup.'
                : 'Choose how you would like to receive your order.');
        }
    }
    let deliveryFee = delivery ? Number(delivery.fee) : 0;
    let freeDelivery = false;
    if (delivery && deliveryFee > 0) {
        const threshold = Number(delivery.freeOver) || Number(settings.freeDeliveryOver) || 0;
        if (threshold > 0 && subtotal >= threshold && !delivery.international) { deliveryFee = 0; freeDelivery = true; }
    }
    const total = round2(subtotal + deliveryFee);
    return { lines, subtotal, deliveryFee: round2(deliveryFee), freeDelivery, total, delivery, deliveryOptions: options, pickupOnly };
}

// ── Order tracking links ─────────────────────────────────────────────────────
const signingKey = () => crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'dev_secret_change_in_production')
    .update('icss-shop-order-v1')
    .digest('hex');

function orderToken(order) {
    return jwt.sign({ tenantId: order.tenant_id }, signingKey(), { algorithm: 'HS256', audience: 'shop-order', subject: order.id, expiresIn: '400d' });
}

function verifyOrderToken(token) {
    if (typeof token !== 'string' || token.length > 2000) throw new Error('This link is not valid.');
    const claims = jwt.verify(token, signingKey(), { algorithms: ['HS256'], audience: 'shop-order' });
    if (!/^[0-9a-f-]{36}$/i.test(claims.sub || '') || !/^[0-9a-f-]{36}$/i.test(claims.tenantId || '')) throw new Error('This link is not valid.');
    return { orderId: claims.sub, tenantId: claims.tenantId };
}

function appBaseUrl() {
    return String(process.env.PUBLIC_APP_URL || process.env.BASE_URL || 'https://icssbookings.com').replace(/\/+$/, '');
}

function trackUrl(order, slug, siteBase = null) {
    const base = siteBase || `${appBaseUrl()}/${encodeURIComponent(slug)}`;
    return `${base}/order#t=${encodeURIComponent(orderToken(order))}`;
}

/** Tracking link on the business's live custom domain when it has one, otherwise on icssbookings.com. */
async function trackUrlFor(order, tenant) {
    const base = await require('./customDomainService').tenantSiteBase(tenant).catch(() => null);
    return trackUrl(order, tenant.slug, base);
}

function orderNumberText(order) {
    return `#${order.order_number}`;
}

function paymentLabel(key) {
    return OFFLINE_METHODS[key]?.label || GATEWAYS[key]?.label || (key === 'none' ? 'No payment needed' : key);
}

module.exports = {
    trackUrlFor,
    PARISHES,
    DELIVERY_PRESETS,
    PRESET_KEYS,
    OFFLINE_METHODS,
    ORDER_STATUSES,
    TRANSITIONS,
    DEFAULT_SETTINGS,
    normalizeShopSettings,
    readShopSettings,
    availablePaymentMethods,
    publicShopSettings,
    normalizeProduct,
    availableStock,
    totalStock,
    publicProduct,
    priceCart,
    orderToken,
    verifyOrderToken,
    trackUrl,
    orderNumberText,
    paymentLabel,
    safeImageUrl,
    clean,
    cleanMultiline,
    round2
};
