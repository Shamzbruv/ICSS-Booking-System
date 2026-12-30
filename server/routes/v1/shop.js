/**
 * Shop Routes — /api/v1/shop
 *
 * Public (tenant from X-Tenant-Slug):
 *   GET  /public                 shop settings + products for the website
 *   POST /public/quote           price a cart for a delivery option
 *   POST /public/orders          place an order
 *   GET  /track                  order status page (X-Order-Token)
 *   POST /track/paid             customer says they paid by link
 *   POST /track/cancel           customer cancels an order that hasn't been prepared
 *
 * Business (staff & owners):
 *   settings, products, orders, status updates, payments, invoices, CSV export
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const { query, transaction } = require('../../db/connection');
const { authenticate, requireTenantOwnership } = require('../../middleware/auth');
const { invalidateTenantCache } = require('../../middleware/tenantResolver');
const { GATEWAYS, isGatewayEnabled, isLinkGateway, isReceiptGateway, buildCheckoutUrl, getGateway, receiptDetails } = require('../../services/paymentGateways');
const { convertForPayPal } = require('../../services/currencyConversion');
const shop = require('../../services/shop');
const { renderOrderInvoice, orderInvoiceAttachment, orderInvoiceNumber } = require('../../services/shopInvoice');
const { sendShopOrderPlacedEmails, sendShopOrderStatusEmail, sendShopOrderTeamNotice } = require('../../services/email');
const { notifySafe } = require('../../services/notifications');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOP_TERMS_VERSION = '2026-12-09';
const MAX_RECEIPT_CHARS = 7 * 1024 * 1024;

const orderLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many orders in a short time. Please wait a few minutes and try again.' }
});
const trackLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a few minutes.' }
});

function fail(res, err, label) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(`[Shop/${label}]`, err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

function httpError(status, message) {
    const err = new Error(message);
    err.status = status;
    return err;
}

function serializeOrder(order) {
    if (!order) return order;
    const out = { ...order };
    for (const key of ['subtotal', 'total', 'delivery_fee']) out[key] = Number(order[key] || 0);
    out.status_label = shop.ORDER_STATUSES[order.status]?.label || order.status;
    out.payment_label = shop.paymentLabel(order.payment_mode);
    out.has_receipt = Boolean(order.receipt_image);
    delete out.receipt_image;
    return out;
}

function serializeItem(item) {
    return { ...item, unit_price: Number(item.unit_price), line_total: Number(item.line_total), quantity: Number(item.quantity) };
}

function adminOrderUrl(order) {
    return `${String(process.env.PUBLIC_APP_URL || process.env.BASE_URL || 'https://icssbookings.com').replace(/\/+$/, '')}/admin/shop.html?order=${encodeURIComponent(order.id)}`;
}

function receiptAttachmentFrom(dataUrl, order) {
    const match = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
    if (!match) return null;
    return { filename: `order-${order.order_number}-payment.${match[2] === 'jpeg' ? 'jpg' : match[2]}`, content: Buffer.from(match[3], 'base64') };
}

async function loadProductsForUpdate(client, tenantId, ids) {
    const valid = [...new Set(ids.filter((id) => UUID.test(id)))];
    if (!valid.length) return new Map();
    const res = await client.query(`SELECT * FROM products WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND archived = false FOR UPDATE`, [tenantId, valid]);
    return new Map(res.rows.map((p) => [p.id, p]));
}

/** Take items out of stock (negative delta) or put them back (positive delta). */
async function adjustStock(client, tenantId, lines, direction) {
    const touched = [];
    for (const line of lines) {
        if (!line.product_id) continue;
        const res = await client.query(`SELECT * FROM products WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [line.product_id, tenantId]);
        const product = res.rows[0];
        if (!product || !product.track_inventory) continue;
        const qty = Number(line.quantity) * direction;
        const variants = Array.isArray(product.variants) ? product.variants : [];
        if (variants.length && line.variant_id) {
            const next = variants.map((v) => v.id === line.variant_id ? { ...v, stock: Math.max(0, (Number(v.stock) || 0) + qty) } : v);
            await client.query(`UPDATE products SET variants = $2, updated_at = NOW() WHERE id = $1`, [product.id, JSON.stringify(next)]);
            touched.push({ ...product, variants: next });
        } else if (!variants.length) {
            const updated = await client.query(`UPDATE products SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) + $2), updated_at = NOW() WHERE id = $1 RETURNING *`, [product.id, qty]);
            touched.push(updated.rows[0]);
        }
    }
    return touched;
}

/** After a sale, warn the team once when a product runs low. */
async function checkLowStock(tenant, products) {
    const settings = shop.readShopSettings(tenant);
    if (!settings.lowStockAlert) return;
    for (const product of products) {
        const left = shop.totalStock(product);
        if (left === null || left > Number(product.low_stock_threshold || 0)) continue;
        const claimed = await query(
            `UPDATE products SET low_stock_alerted_at = NOW() WHERE id = $1 AND ($2::int = 0 OR low_stock_alerted_at IS NULL OR low_stock_alerted_at < NOW() - INTERVAL '12 hours') RETURNING id`,
            [product.id, left]
        );
        if (!claimed.rows.length) continue;
        notifySafe(tenant.id, {
            type: 'shop_stock',
            title: left === 0 ? `Sold out: ${product.name}` : `Running low: ${product.name}`,
            body: left === 0 ? 'Customers can’t buy it until you add more stock.' : `Only ${left} left in stock.`,
            url: `/admin/shop.html?tab=products&product=${product.id}`,
            tag: `stock-${product.id}`
        });
    }
}

async function logEvent(runQuery, order, { actor = 'system', userId = null, from = null, to = null, note = null, notified = false }) {
    await runQuery(
        `INSERT INTO shop_order_events (order_id, tenant_id, actor, actor_user_id, from_status, to_status, note, customer_notified)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [order.id, order.tenant_id, actor, userId, from, to, note ? shop.clean(note, 500) : null, notified]
    );
}

function paymentDetails(tenant, order) {
    const key = order.payment_mode;
    const details = { key, label: shop.paymentLabel(key), kind: shop.OFFLINE_METHODS[key] ? 'offline' : (GATEWAYS[key]?.kind || 'none') };
    const reference = orderInvoiceNumber(order);
    if (order.status === 'pending_payment' && order.payment_status !== 'paid') {
        if (key === 'paypal' && tenant.paypal_payment_link) {
            const conversion = convertForPayPal(Number(order.total), String(order.currency || 'JMD').toUpperCase());
            details.checkoutUrl = `${String(tenant.paypal_payment_link).replace(/\/$/, '')}/${conversion.usdAmount.toFixed(2)}USD`;
            details.usdAmount = conversion.usdAmount;
        } else if (isLinkGateway(key)) {
            details.checkoutUrl = buildCheckoutUrl(tenant, key, { amount: Number(order.total), currency: order.currency, reference });
        }
    }
    if (key === 'manual') details.instructions = tenant.bank_transfer_instructions || '';
    else if (GATEWAYS[key] && !GATEWAYS[key].legacy) {
        const config = tenant.payment_settings?.gateways?.[key] || {};
        if (config.instructions) details.instructions = config.instructions;
        if (GATEWAYS[key].kind === 'receipt' && config.handle) Object.assign(details, receiptDetails(GATEWAYS[key], config));
    }
    details.reference = reference;
    return details;
}

// ═════════════════════════════════════════════════════════════════════════════
// Public storefront
// ═════════════════════════════════════════════════════════════════════════════

router.get('/public', async (req, res) => {
    try {
        const settings = shop.publicShopSettings(req.tenant);
        if (!settings.enabled) return res.json({ shop: { enabled: false }, products: [], categories: [] });
        const result = await query(
            `SELECT * FROM products WHERE tenant_id = $1 AND active = true AND archived = false
             ORDER BY featured DESC, sort_order ASC, created_at DESC LIMIT 500`,
            [req.tenant.id]
        );
        const products = result.rows.map((p) => shop.publicProduct({ ...p, currency: settings.currency }));
        const categories = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();
        res.set('Cache-Control', 'no-store');
        res.json({ shop: settings, products, categories });
    } catch (err) { fail(res, err, 'Public'); }
});

router.post('/public/quote', trackLimiter, async (req, res) => {
    try {
        const settings = shop.readShopSettings(req.tenant);
        if (!settings.enabled) throw httpError(404, 'This shop is closed right now.');
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        const result = await query(`SELECT * FROM products WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND archived = false`, [req.tenant.id, items.map((i) => String(i?.product_id || '')).filter((id) => UUID.test(id))]);
        const products = new Map(result.rows.map((p) => [p.id, p]));
        const priced = shop.priceCart(items, products, settings, req.body?.delivery_key || null);
        res.json({
            lines: priced.lines,
            subtotal: priced.subtotal,
            deliveryFee: priced.deliveryFee,
            freeDelivery: priced.freeDelivery,
            total: priced.total,
            currency: settings.currency,
            pickupOnly: priced.pickupOnly,
            deliveryOptions: priced.deliveryOptions,
            paymentMethods: shop.availablePaymentMethods(req.tenant, settings, priced.delivery?.kind || null)
        });
    } catch (err) { fail(res, err, 'Quote'); }
});

function readCustomer(body, { requireEmail }) {
    const c = body?.customer || {};
    const name = shop.clean(c.name, 120);
    const phone = shop.clean(c.phone, 40);
    const email = shop.clean(c.email, 254).toLowerCase();
    if (!name) throw httpError(400, 'Enter your name.');
    if (phone.replace(/\D/g, '').length < 7) throw httpError(400, 'Enter a phone number we can reach you on.');
    if (requireEmail && !email) throw httpError(400, 'Enter your email so we can send your receipt and updates.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, 'Enter a valid email address.');
    return { name, phone, email };
}

function readAddress(body, delivery) {
    const a = body?.address || {};
    if (delivery.kind === 'pickup') return {};
    const parish = shop.PARISHES.includes(a.parish) ? a.parish : '';
    if (delivery.kind === 'station') {
        const station = shop.clean(a.station, 120);
        if (!station) throw httpError(400, `Please fill in “${delivery.stationLabel || 'Where you will collect it'}”.`);
        if (!parish && !delivery.international) throw httpError(400, 'Choose your parish.');
        if (delivery.parishes && parish && !delivery.parishes.includes(parish)) throw httpError(400, `${delivery.label} isn’t available in ${parish}.`);
        return { station, parish, directions: shop.clean(a.directions, 200) };
    }
    const line1 = shop.clean(a.line1, 150);
    const town = shop.clean(a.town, 80);
    if (!line1) throw httpError(400, 'Enter your street address.');
    if (!town) throw httpError(400, 'Enter your town or district.');
    const out = { line1, line2: shop.clean(a.line2, 150), town, directions: shop.clean(a.directions, 200) };
    if (delivery.international) {
        out.country = shop.clean(a.country, 60);
        out.postcode = shop.clean(a.postcode, 20);
        if (!out.country) throw httpError(400, 'Enter the country to ship to.');
    } else {
        if (!parish) throw httpError(400, 'Choose your parish.');
        if (delivery.parishes && !delivery.parishes.includes(parish)) throw httpError(400, `${delivery.label} isn’t available in ${parish}. Choose another option.`);
        out.parish = parish;
        out.country = 'Jamaica';
    }
    return out;
}

/**
 * Create an order. Used by the public checkout and by staff (phone / walk-in
 * sales). Everything that touches stock happens inside one transaction with the
 * tenant row locked, so two customers can't buy the last item twice.
 */
async function createOrder(tenant, body, { assisted = false, user = null } = {}) {
    const settings = shop.readShopSettings(tenant);
    if (!settings.enabled && !assisted) throw httpError(404, 'This shop is closed right now.');
    if (!assisted && body?.terms_accepted !== true) throw httpError(400, 'Please accept the terms to place your order.');
    const customer = readCustomer(body, { requireEmail: !assisted });
    const note = shop.cleanMultiline(body?.note, 500);
    const items = Array.isArray(body?.items) ? body.items : [];

    const created = await transaction(async (client) => {
        await client.query(`SELECT id FROM tenants WHERE id = $1 FOR UPDATE`, [tenant.id]);
        const products = await loadProductsForUpdate(client, tenant.id, items.map((i) => String(i?.product_id || '')));
        const deliverySettings = assisted ? { ...settings, deliveryOptions: settings.deliveryOptions.map((d) => ({ ...d, enabled: d.enabled || d.kind === 'pickup' })) } : settings;
        const priced = shop.priceCart(items, products, deliverySettings, body?.delivery_key || null);
        if (!priced.delivery) throw httpError(400, 'Choose how you would like to receive your order.');
        if (!assisted && settings.minOrder && priced.subtotal < settings.minOrder) {
            throw httpError(400, `The minimum order is ${settings.currency} ${settings.minOrder.toLocaleString('en-US')}.`);
        }
        const address = readAddress(body, priced.delivery);

        // ── Payment ──────────────────────────────────────────────────────────
        let paymentMode = String(body?.payment_method || '');
        let status = 'confirmed';
        let paymentStatus = 'unpaid';
        let receipt = null;
        if (assisted) {
            if (!['in_person', 'cash_on_pickup', 'cash_on_delivery'].includes(paymentMode) && (!GATEWAYS[paymentMode] || GATEWAYS[paymentMode].bookingOnly)) paymentMode = 'in_person';
            if (body?.mark_paid === true || paymentMode === 'in_person') paymentStatus = body?.mark_paid === false ? 'unpaid' : 'paid';
        } else if (priced.total > 0) {
            const allowed = shop.availablePaymentMethods(tenant, settings, priced.delivery.kind);
            if (!allowed.length) throw httpError(400, 'This shop isn’t taking payments online yet. Please contact the business to order.');
            const method = allowed.find((m) => m.key === paymentMode);
            if (!method) throw httpError(400, 'Choose how you would like to pay.');
            if (method.kind === 'link') status = 'pending_payment';
            else if (method.kind === 'receipt') {
                receipt = String(body?.receipt_image || '');
                if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(receipt) || receipt.length > MAX_RECEIPT_CHARS) {
                    throw httpError(400, `Upload a screenshot of your ${method.label} payment (PNG, JPG or WebP, up to 5 MB).`);
                }
                status = 'payment_review';
                paymentStatus = 'pending';
            }
        } else {
            paymentMode = 'none';
            paymentStatus = 'paid';
        }

        const seq = await client.query(`UPDATE tenants SET shop_order_seq = COALESCE(shop_order_seq, 1000) + 1 WHERE id = $1 RETURNING shop_order_seq`, [tenant.id]);
        const orderNumber = seq.rows[0].shop_order_seq;
        const inserted = await client.query(
            `INSERT INTO shop_orders (tenant_id, order_number, status, payment_mode, payment_status, receipt_image,
                customer_name, customer_email, customer_phone, delivery_key, delivery_label, delivery_kind, delivery_fee, delivery_address,
                subtotal, total, currency, customer_note, terms_accepted_at, source, paid_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING *`,
            [tenant.id, orderNumber, status, paymentMode || 'none', paymentStatus, receipt,
                customer.name, customer.email || null, customer.phone, priced.delivery.key, priced.delivery.label, priced.delivery.kind, priced.deliveryFee, JSON.stringify(address),
                priced.subtotal, priced.total, settings.currency, note || null, assisted ? null : new Date(), assisted ? 'staff' : 'online', paymentStatus === 'paid' ? new Date() : null]
        );
        const order = inserted.rows[0];
        const lines = [];
        for (const line of priced.lines) {
            const row = await client.query(
                `INSERT INTO shop_order_items (order_id, tenant_id, product_id, variant_id, name, variant_label, sku, unit_price, quantity, line_total, image_url)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
                [order.id, tenant.id, line.product_id, line.variant_id, line.name, line.variant_label, line.sku, line.unit_price, line.quantity, line.line_total, line.image_url]
            );
            lines.push(row.rows[0]);
        }
        const touched = await adjustStock(client, tenant.id, priced.lines, -1);
        await logEvent(client.query.bind(client), order, {
            actor: assisted ? 'staff' : 'customer', userId: user?.id || null, to: status,
            note: assisted ? `Order taken by staff${paymentStatus === 'paid' ? ' (paid)' : ''}` : `Placed online · ${shop.paymentLabel(order.payment_mode)}`
        });
        if (!assisted) {
            await client.query(
                `INSERT INTO audit_log (tenant_id, action, entity, entity_id, new_status, metadata) VALUES ($1, 'shop_order_placed', 'shop_order', $2, $3, $4)`,
                [tenant.id, order.id, status, JSON.stringify({ termsVersion: SHOP_TERMS_VERSION, total: priced.total })]
            ).catch(() => {});
        }
        return { order, lines, touched };
    });

    const { order, lines, touched } = created;
    const payment = paymentDetails(tenant, order);
    const trackUrl = await shop.trackUrlFor(order, tenant);

    // Follow-ups never block the order.
    (async () => {
        const attachment = await orderInvoiceAttachment(order, lines, tenant).catch(() => null);
        await sendShopOrderPlacedEmails(order, lines, tenant, {
            trackUrl,
            adminUrl: adminOrderUrl(order),
            payment,
            attachment,
            receiptAttachment: receiptAttachmentFrom(order.receipt_image, order)
        });
    })().catch((err) => console.error('[Shop/Emails]', err.message));
    const itemCount = lines.reduce((n, l) => n + Number(l.quantity), 0);
    notifySafe(tenant.id, {
        type: 'shop_order',
        title: order.status === 'payment_review' ? `New order #${order.order_number} · payment to verify` : `New order #${order.order_number} · ${order.currency} ${Number(order.total).toLocaleString('en-US')}`,
        body: `${order.customer_name} · ${itemCount} item${itemCount === 1 ? '' : 's'} · ${order.delivery_label}`,
        url: `/admin/shop.html?order=${order.id}`,
        excludeUserId: user?.id || null,
        tag: `order-${order.id}`
    });
    checkLowStock(tenant, touched).catch((err) => console.error('[Shop/LowStock]', err.message));

    return { order, lines, payment, trackUrl, trackToken: shop.orderToken(order) };
}

router.post('/public/orders', orderLimiter, async (req, res) => {
    try {
        const result = await createOrder(req.tenant, req.body || {});
        res.status(201).json({
            success: true,
            order: serializeOrder(result.order),
            items: result.lines.map(serializeItem),
            payment: result.payment,
            trackToken: result.trackToken
        });
    } catch (err) { fail(res, err, 'Order'); }
});

// ── Customer order page (signed link from their email) ───────────────────────
async function loadTracked(req) {
    let claims;
    try { claims = shop.verifyOrderToken(req.headers['x-order-token']); }
    catch { throw httpError(401, 'This order link is invalid or has expired. Please contact the business.'); }
    if (claims.tenantId !== req.tenant.id) throw httpError(401, 'This order link belongs to another business.');
    const res = await query(`SELECT * FROM shop_orders WHERE id = $1 AND tenant_id = $2`, [claims.orderId, req.tenant.id]);
    if (!res.rows[0]) throw httpError(404, 'We couldn’t find this order.');
    return res.rows[0];
}

// Wording the customer sees (the dashboard uses the team's wording, e.g. "To fulfil").
function customerLabel(status, kind) {
    const labels = {
        pending_payment: 'Awaiting payment', payment_review: 'Payment being verified', confirmed: 'Order confirmed',
        processing: 'Being packed', ready_for_pickup: 'Ready for pickup', shipped: kind === 'station' ? 'Sent to your collection point' : 'On the way',
        completed: kind === 'pickup' ? 'Collected' : 'Delivered', cancelled: 'Cancelled'
    };
    return labels[status] || shop.ORDER_STATUSES[status]?.label || status;
}

async function trackedPayload(tenant, order) {
    const [items, events] = await Promise.all([
        query(`SELECT name, variant_label, unit_price, quantity, line_total, image_url FROM shop_order_items WHERE order_id = $1 ORDER BY name`, [order.id]),
        query(`SELECT to_status, note, actor, created_at FROM shop_order_events WHERE order_id = $1 AND to_status IS NOT NULL ORDER BY created_at ASC`, [order.id])
    ]);
    const settings = shop.readShopSettings(tenant);
    const o = serializeOrder(order);
    delete o.staff_note;
    o.status_label = customerLabel(order.status, order.delivery_kind);
    return {
        order: o,
        items: items.rows.map(serializeItem),
        timeline: events.rows.map((e) => ({ status: e.to_status, label: customerLabel(e.to_status, order.delivery_kind), at: e.created_at, note: e.actor === 'staff' || e.actor === 'customer' ? e.note : null })),
        payment: paymentDetails(tenant, order),
        pickup: order.delivery_kind === 'pickup' ? settings.pickup : null,
        canCancel: ['pending_payment', 'payment_review'].includes(order.status) || (order.status === 'confirmed' && order.payment_status !== 'paid'),
        business: { name: tenant.site_config?.brand?.name || tenant.branding?.businessName || tenant.name, phone: tenant.site_config?.contact?.phone || null, email: tenant.site_config?.contact?.email || null }
    };
}

router.get('/track', trackLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
        const order = await loadTracked(req);
        res.json(await trackedPayload(req.tenant, order));
    } catch (err) { fail(res, err, 'Track'); }
});

router.post('/track/paid', trackLimiter, async (req, res) => {
    try {
        const order = await loadTracked(req);
        if (order.status !== 'pending_payment') throw httpError(409, 'This order isn’t waiting for payment.');
        const reference = shop.clean(req.body?.reference, 120);
        const updated = await query(`UPDATE shop_orders SET payment_reference = COALESCE(NULLIF($2, ''), payment_reference), updated_at = NOW() WHERE id = $1 RETURNING *`, [order.id, reference]);
        await logEvent(query, order, { actor: 'customer', note: `Customer says they paid${reference ? ` (ref ${reference})` : ''}` });
        notifySafe(req.tenant.id, {
            type: 'shop_order',
            title: `Order #${order.order_number}: customer says they paid`,
            body: `Check your ${shop.paymentLabel(order.payment_mode)} account for ${order.currency} ${Number(order.total).toLocaleString('en-US')}${reference ? ` · ref ${reference}` : ''}, then confirm the order.`,
            url: `/admin/shop.html?order=${order.id}`,
            tag: `order-${order.id}`
        });
        res.json(await trackedPayload(req.tenant, updated.rows[0]));
    } catch (err) { fail(res, err, 'TrackPaid'); }
});

router.post('/track/cancel', trackLimiter, async (req, res) => {
    try {
        const order = await loadTracked(req);
        const reason = shop.clean(req.body?.reason, 300);
        const updated = await transaction(async (client) => {
            const locked = (await client.query(`SELECT * FROM shop_orders WHERE id = $1 FOR UPDATE`, [order.id])).rows[0];
            const cancellable = ['pending_payment', 'payment_review'].includes(locked.status) || (locked.status === 'confirmed' && locked.payment_status !== 'paid');
            if (!cancellable) throw httpError(409, 'This order is already being prepared. Please contact the business to change it.');
            return cancelInTransaction(client, locked, { actor: 'customer', reason: reason || 'Cancelled by the customer' });
        });
        sendShopOrderTeamNotice(updated, req.tenant, { subject: 'Order cancelled by customer', message: `${updated.customer_name} cancelled order #${updated.order_number}.${reason ? ` Reason: ${reason}` : ''} The items are back in stock.` }).catch(console.error);
        notifySafe(req.tenant.id, { type: 'shop_order', title: `Order #${updated.order_number} cancelled by customer`, body: reason || 'Items were returned to stock.', url: `/admin/shop.html?order=${updated.id}`, tag: `order-${updated.id}` });
        res.json(await trackedPayload(req.tenant, updated));
    } catch (err) { fail(res, err, 'TrackCancel'); }
});

async function cancelInTransaction(client, order, { actor, userId = null, reason }) {
    if (!order.stock_released) {
        const items = await client.query(`SELECT product_id, variant_id, quantity FROM shop_order_items WHERE order_id = $1`, [order.id]);
        await adjustStock(client, order.tenant_id, items.rows, +1);
    }
    const updated = await client.query(
        `UPDATE shop_orders SET status = 'cancelled', cancel_reason = $2, cancelled_by = $3, stock_released = true,
            payment_status = CASE WHEN payment_status = 'pending' THEN 'rejected' ELSE payment_status END, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [order.id, reason || null, actor]
    );
    await logEvent(client.query.bind(client), order, { actor, userId, from: order.status, to: 'cancelled', note: reason });
    return updated.rows[0];
}

// ═════════════════════════════════════════════════════════════════════════════
// Business dashboard
// ═════════════════════════════════════════════════════════════════════════════
const staff = [authenticate, requireTenantOwnership('staff', 'tenant_admin')];
const owner = [authenticate, requireTenantOwnership('tenant_admin')];

router.get('/settings', ...staff, async (req, res) => {
    const settings = shop.readShopSettings(req.tenant);
    const gateways = Object.values(GATEWAYS).filter((g) => !g.bookingOnly).map((g) => ({ key: g.key, label: g.label, kind: g.kind, connected: isGatewayEnabled(req.tenant, g.key) }));
    res.json({
        settings,
        presets: shop.DELIVERY_PRESETS,
        parishes: shop.PARISHES,
        gateways,
        offlineMethods: Object.values(shop.OFFLINE_METHODS),
        shopUrl: `/${req.tenant.slug}/shop`
    });
});

router.put('/settings', ...owner, async (req, res) => {
    try {
        const settings = shop.normalizeShopSettings(req.body?.settings || {}, req.tenant.shop_settings || {});
        await query(`UPDATE tenants SET shop_settings = $2, updated_at = NOW() WHERE id = $1`, [req.tenant.id, JSON.stringify(settings)]);
        invalidateTenantCache(req.tenant.slug);
        res.json({ success: true, settings });
    } catch (err) { fail(res, err, 'Settings'); }
});

// ── Products ─────────────────────────────────────────────────────────────────
function adminProduct(p, soldMap = {}) {
    return {
        ...p,
        price: Number(p.price),
        compare_at_price: p.compare_at_price == null ? null : Number(p.compare_at_price),
        total_stock: shop.totalStock(p),
        sold: soldMap[p.id] || 0
    };
}

router.get('/products', ...staff, async (req, res) => {
    try {
        const [products, sold] = await Promise.all([
            query(`SELECT * FROM products WHERE tenant_id = $1 AND archived = false ORDER BY sort_order ASC, created_at DESC`, [req.tenant.id]),
            query(`SELECT i.product_id, SUM(i.quantity)::int AS sold FROM shop_order_items i JOIN shop_orders o ON o.id = i.order_id
                   WHERE i.tenant_id = $1 AND o.status <> 'cancelled' GROUP BY i.product_id`, [req.tenant.id])
        ]);
        const soldMap = Object.fromEntries(sold.rows.map((r) => [r.product_id, r.sold]));
        res.json({ products: products.rows.map((p) => adminProduct(p, soldMap)) });
    } catch (err) { fail(res, err, 'Products'); }
});

router.post('/products', ...staff, async (req, res) => {
    try {
        const p = shop.normalizeProduct(req.body || {});
        const count = await query(`SELECT COUNT(*)::int AS n FROM products WHERE tenant_id = $1 AND archived = false`, [req.tenant.id]);
        if (count.rows[0].n >= 500) throw httpError(400, 'You can list up to 500 products.');
        const result = await query(
            `INSERT INTO products (tenant_id, name, description, category, price, compare_at_price, currency, images, sku, track_inventory, stock_quantity,
                low_stock_threshold, variant_label, variants, max_per_order, active, featured, pickup_only, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
            [req.tenant.id, p.name, p.description, p.category, p.price, p.compare_at_price, shop.readShopSettings(req.tenant).currency, JSON.stringify(p.images), p.sku,
                p.track_inventory, p.stock_quantity, p.low_stock_threshold, p.variant_label, JSON.stringify(p.variants), p.max_per_order, p.active, p.featured, p.pickup_only, count.rows[0].n]
        );
        res.status(201).json({ success: true, product: adminProduct(result.rows[0]) });
    } catch (err) { fail(res, err, 'ProductCreate'); }
});

router.patch('/products/:id', ...staff, async (req, res) => {
    try {
        if (!UUID.test(req.params.id)) throw httpError(404, 'Product not found.');
        const existing = await query(`SELECT * FROM products WHERE id = $1 AND tenant_id = $2 AND archived = false`, [req.params.id, req.tenant.id]);
        if (!existing.rows[0]) throw httpError(404, 'Product not found.');
        // Quick toggles from the product list send only one field.
        const merged = { ...existing.rows[0], price: Number(existing.rows[0].price), ...req.body };
        const p = shop.normalizeProduct(merged);
        const result = await query(
            `UPDATE products SET name=$3, description=$4, category=$5, price=$6, compare_at_price=$7, images=$8, sku=$9, track_inventory=$10, stock_quantity=$11,
                low_stock_threshold=$12, variant_label=$13, variants=$14, max_per_order=$15, active=$16, featured=$17, pickup_only=$18,
                low_stock_alerted_at = NULL, updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2 RETURNING *`,
            [req.params.id, req.tenant.id, p.name, p.description, p.category, p.price, p.compare_at_price, JSON.stringify(p.images), p.sku, p.track_inventory,
                p.stock_quantity, p.low_stock_threshold, p.variant_label, JSON.stringify(p.variants), p.max_per_order, p.active, p.featured, p.pickup_only]
        );
        res.json({ success: true, product: adminProduct(result.rows[0]) });
    } catch (err) { fail(res, err, 'ProductUpdate'); }
});

router.post('/products/reorder', ...staff, async (req, res) => {
    try {
        const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((id) => UUID.test(id)).slice(0, 500);
        await transaction(async (client) => {
            for (let i = 0; i < ids.length; i += 1) {
                await client.query(`UPDATE products SET sort_order = $3 WHERE id = $1 AND tenant_id = $2`, [ids[i], req.tenant.id, i]);
            }
        });
        res.json({ success: true });
    } catch (err) { fail(res, err, 'Reorder'); }
});

router.delete('/products/:id', ...staff, async (req, res) => {
    try {
        if (!UUID.test(req.params.id)) throw httpError(404, 'Product not found.');
        const used = await query(`SELECT 1 FROM shop_order_items WHERE product_id = $1 AND tenant_id = $2 LIMIT 1`, [req.params.id, req.tenant.id]);
        // Products that were ever ordered are archived so old orders keep their history.
        const result = used.rows.length
            ? await query(`UPDATE products SET archived = true, active = false, updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING id`, [req.params.id, req.tenant.id])
            : await query(`DELETE FROM products WHERE id = $1 AND tenant_id = $2 RETURNING id`, [req.params.id, req.tenant.id]);
        if (!result.rows.length) throw httpError(404, 'Product not found.');
        res.json({ success: true, archived: Boolean(used.rows.length) });
    } catch (err) { fail(res, err, 'ProductDelete'); }
});

// ── Orders ───────────────────────────────────────────────────────────────────
const OPEN_STATUSES = Object.entries(shop.ORDER_STATUSES).filter(([, v]) => v.open).map(([k]) => k);

router.get('/orders/summary', ...staff, async (req, res) => {
    try {
        const tz = req.tenant.branding?.timezone || 'America/Jamaica';
        const [counts, sales, stock] = await Promise.all([
            query(`SELECT status, COUNT(*)::int AS n FROM shop_orders WHERE tenant_id = $1 GROUP BY status`, [req.tenant.id]),
            query(`SELECT
                     COALESCE(SUM(total) FILTER (WHERE (created_at AT TIME ZONE $2)::date = (NOW() AT TIME ZONE $2)::date), 0) AS today,
                     COALESCE(SUM(total) FILTER (WHERE date_trunc('month', created_at AT TIME ZONE $2) = date_trunc('month', NOW() AT TIME ZONE $2)), 0) AS month,
                     COUNT(*) FILTER (WHERE date_trunc('month', created_at AT TIME ZONE $2) = date_trunc('month', NOW() AT TIME ZONE $2))::int AS month_orders
                   FROM shop_orders WHERE tenant_id = $1 AND status <> 'cancelled'`, [req.tenant.id, tz]),
            query(`SELECT * FROM products WHERE tenant_id = $1 AND archived = false AND active = true AND track_inventory = true`, [req.tenant.id])
        ]);
        const byStatus = Object.fromEntries(counts.rows.map((r) => [r.status, r.n]));
        const lowStock = stock.rows.filter((p) => { const left = shop.totalStock(p); return left !== null && left <= Number(p.low_stock_threshold || 0); })
            .map((p) => ({ id: p.id, name: p.name, left: shop.totalStock(p) }));
        const settings = shop.readShopSettings(req.tenant);
        res.json({
            enabled: settings.enabled,
            currency: settings.currency,
            byStatus,
            needsAction: (byStatus.payment_review || 0) + (byStatus.pending_payment || 0) + (byStatus.confirmed || 0) + (byStatus.processing || 0),
            open: OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] || 0), 0),
            salesToday: Number(sales.rows[0].today),
            salesMonth: Number(sales.rows[0].month),
            ordersMonth: sales.rows[0].month_orders,
            lowStock
        });
    } catch (err) { fail(res, err, 'Summary'); }
});

function orderFilters(req) {
    const params = [req.tenant.id];
    const where = ['tenant_id = $1'];
    const status = String(req.query.status || 'open');
    if (status === 'open') where.push(`status = ANY('{${OPEN_STATUSES.join(',')}}'::text[])`);
    else if (shop.ORDER_STATUSES[status]) { params.push(status); where.push(`status = $${params.length}`); }
    const q = shop.clean(req.query.q, 80);
    if (q) {
        params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
        const i = params.length;
        const num = Number(q.replace(/^#/, ''));
        where.push(`(customer_name ILIKE $${i} OR customer_email ILIKE $${i} OR customer_phone ILIKE $${i} OR tracking_number ILIKE $${i}${Number.isInteger(num) && num > 0 ? ` OR order_number = ${num}` : ''})`);
    }
    return { where: where.join(' AND '), params };
}

router.get('/orders', ...staff, async (req, res) => {
    try {
        const { where, params } = orderFilters(req);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        const result = await query(
            `SELECT o.*, (SELECT COALESCE(SUM(quantity), 0)::int FROM shop_order_items i WHERE i.order_id = o.id) AS item_count,
                    (SELECT string_agg(name, ', ' ORDER BY name) FROM (SELECT name FROM shop_order_items i WHERE i.order_id = o.id LIMIT 3) n) AS item_names
             FROM shop_orders o WHERE ${where} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`,
            params
        );
        const total = await query(`SELECT COUNT(*)::int AS n FROM shop_orders WHERE ${where}`, params);
        res.json({ orders: result.rows.map(serializeOrder), total: total.rows[0].n, limit, offset });
    } catch (err) { fail(res, err, 'Orders'); }
});

function csvCell(value) {
    const text = String(value ?? '');
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

router.get('/orders/export.csv', ...staff, async (req, res) => {
    try {
        const { where, params } = orderFilters({ ...req, query: { ...req.query, status: req.query.status || 'all' } });
        const result = await query(
            `SELECT o.*, (SELECT string_agg(i.quantity || ' x ' || i.name || COALESCE(' (' || i.variant_label || ')', ''), '; ') FROM shop_order_items i WHERE i.order_id = o.id) AS items
             FROM shop_orders o WHERE ${where} ORDER BY created_at DESC LIMIT 5000`, params
        );
        const header = ['Order', 'Date', 'Status', 'Customer', 'Phone', 'Email', 'Items', 'Delivery', 'Address', 'Subtotal', 'Delivery fee', 'Total', 'Currency', 'Payment', 'Payment status', 'Tracking'];
        const rows = result.rows.map((o) => {
            const a = o.delivery_address || {};
            return [o.order_number, new Date(o.created_at).toISOString(), shop.ORDER_STATUSES[o.status]?.label || o.status, o.customer_name, o.customer_phone, o.customer_email, o.items,
                o.delivery_label, [a.station, a.line1, a.line2, a.town, a.parish, a.country].filter(Boolean).join(', '), o.subtotal, o.delivery_fee, o.total, o.currency,
                shop.paymentLabel(o.payment_mode), o.payment_status, o.tracking_number].map(csvCell).join(',');
        });
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="orders-${new Date().toISOString().slice(0, 10)}.csv"`);
        res.send([header.join(','), ...rows].join('\n'));
    } catch (err) { fail(res, err, 'Export'); }
});

router.post('/orders', ...staff, async (req, res) => {
    try {
        const result = await createOrder(req.tenant, req.body || {}, { assisted: true, user: req.user });
        res.status(201).json({ success: true, order: serializeOrder(result.order) });
    } catch (err) { fail(res, err, 'StaffOrder'); }
});

async function loadOrder(req, client = null) {
    if (!UUID.test(req.params.id)) throw httpError(404, 'Order not found.');
    const run = client ? client.query.bind(client) : query;
    const res = await run(`SELECT * FROM shop_orders WHERE id = $1 AND tenant_id = $2${client ? ' FOR UPDATE' : ''}`, [req.params.id, req.tenant.id]);
    if (!res.rows[0]) throw httpError(404, 'Order not found.');
    return res.rows[0];
}

async function orderDetail(tenant, order) {
    const [items, events] = await Promise.all([
        query(`SELECT * FROM shop_order_items WHERE order_id = $1 ORDER BY name`, [order.id]),
        query(`SELECT e.*, u.name AS actor_name FROM shop_order_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.order_id = $1 ORDER BY e.created_at DESC`, [order.id])
    ]);
    const next = shop.TRANSITIONS[order.status] || [];
    return {
        order: serializeOrder(order),
        items: items.rows.map(serializeItem),
        events: events.rows,
        transitions: next.filter((s) => s !== 'ready_for_pickup' || order.delivery_kind === 'pickup').filter((s) => s !== 'shipped' || order.delivery_kind !== 'pickup')
            .map((s) => ({ status: s, label: shop.ORDER_STATUSES[s].label })),
        payment: paymentDetails(tenant, order),
        trackUrl: await shop.trackUrlFor(order, tenant)
    };
}

router.get('/orders/:id', ...staff, async (req, res) => {
    try { res.json(await orderDetail(req.tenant, await loadOrder(req))); }
    catch (err) { fail(res, err, 'Order'); }
});

router.get('/orders/:id/receipt', ...staff, async (req, res) => {
    try {
        const order = await loadOrder(req);
        if (!order.receipt_image) throw httpError(404, 'No receipt was uploaded for this order.');
        res.set('Cache-Control', 'no-store');
        res.json({ receipt: order.receipt_image });
    } catch (err) { fail(res, err, 'Receipt'); }
});

router.get('/orders/:id/invoice.pdf', ...staff, async (req, res) => {
    try {
        const order = await loadOrder(req);
        const items = await query(`SELECT * FROM shop_order_items WHERE order_id = $1 ORDER BY name`, [order.id]);
        const pdf = await renderOrderInvoice(order, items.rows, req.tenant);
        res.set('Content-Type', 'application/pdf');
        res.set('Content-Disposition', `attachment; filename="${orderInvoiceNumber(order)}.pdf"`);
        res.send(pdf);
    } catch (err) { fail(res, err, 'Invoice'); }
});

router.patch('/orders/:id', ...staff, async (req, res) => {
    try {
        const order = await loadOrder(req);
        const trackingUrl = shop.clean(req.body?.tracking_url, 500);
        if (trackingUrl && !/^https:\/\//i.test(trackingUrl)) throw httpError(400, 'Tracking links must start with https://');
        const updated = await query(
            `UPDATE shop_orders SET staff_note = $3, tracking_number = $4, tracking_url = $5, updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING *`,
            [order.id, req.tenant.id,
                req.body?.staff_note === undefined ? order.staff_note : shop.cleanMultiline(req.body.staff_note, 1000) || null,
                req.body?.tracking_number === undefined ? order.tracking_number : shop.clean(req.body.tracking_number, 80) || null,
                req.body?.tracking_url === undefined ? order.tracking_url : trackingUrl || null]
        );
        res.json(await orderDetail(req.tenant, updated.rows[0]));
    } catch (err) { fail(res, err, 'OrderUpdate'); }
});

async function itemsFor(orderId) {
    return (await query(`SELECT * FROM shop_order_items WHERE order_id = $1 ORDER BY name`, [orderId])).rows;
}

async function emailCustomer(tenant, order, status, note) {
    const items = await itemsFor(order.id);
    const attach = ['confirmed', 'completed'].includes(status) ? await orderInvoiceAttachment(order, items, tenant).catch(() => null) : null;
    return sendShopOrderStatusEmail(order, items, tenant, { status, note, trackUrl: await shop.trackUrlFor(order, tenant), attachment: attach });
}

// POST /orders/:id/status — { status, note, notify_customer, tracking_number, tracking_url }
router.post('/orders/:id/status', ...staff, async (req, res) => {
    try {
        const next = String(req.body?.status || '');
        const note = shop.clean(req.body?.note, 500);
        const notifyCustomer = req.body?.notify_customer !== false;
        const trackingUrl = shop.clean(req.body?.tracking_url, 500);
        if (trackingUrl && !/^https:\/\//i.test(trackingUrl)) throw httpError(400, 'Tracking links must start with https://');
        const { before, after } = await transaction(async (client) => {
            const order = await loadOrder(req, client);
            const allowed = shop.TRANSITIONS[order.status] || [];
            if (!allowed.includes(next)) throw httpError(409, `This order is ${shop.ORDER_STATUSES[order.status]?.label.toLowerCase() || order.status} and can’t be moved to “${shop.ORDER_STATUSES[next]?.label || next}”.`);
            if (next === 'cancelled') {
                return { before: order, after: await cancelInTransaction(client, order, { actor: 'staff', userId: req.user.id, reason: note || 'Cancelled by the business' }) };
            }
            const sets = ['status = $3', 'updated_at = NOW()'];
            const params = [order.id, req.tenant.id, next];
            // Confirming an order that was waiting on payment means the money arrived.
            if (['pending_payment', 'payment_review'].includes(order.status) && next === 'confirmed') sets.push(`payment_status = 'paid'`, 'paid_at = NOW()');
            if (['shipped', 'ready_for_pickup'].includes(next)) sets.push('fulfilled_at = COALESCE(fulfilled_at, NOW())');
            if (next === 'completed') {
                sets.push('completed_at = NOW()', 'fulfilled_at = COALESCE(fulfilled_at, NOW())');
                // Cash orders are paid on handover.
                if (['cash_on_pickup', 'cash_on_delivery', 'in_person'].includes(order.payment_mode) && order.payment_status !== 'paid') sets.push(`payment_status = 'paid'`, 'paid_at = NOW()');
            }
            if (req.body?.tracking_number !== undefined) { params.push(shop.clean(req.body.tracking_number, 80) || null); sets.push(`tracking_number = $${params.length}`); }
            if (req.body?.tracking_url !== undefined) { params.push(trackingUrl || null); sets.push(`tracking_url = $${params.length}`); }
            const updated = await client.query(`UPDATE shop_orders SET ${sets.join(', ')} WHERE id = $1 AND tenant_id = $2 RETURNING *`, params);
            await logEvent(client.query.bind(client), order, { actor: 'staff', userId: req.user.id, from: order.status, to: next, note, notified: notifyCustomer && Boolean(order.customer_email) });
            return { before: order, after: updated.rows[0] };
        });
        if (notifyCustomer) emailCustomer(req.tenant, after, next, note).catch((err) => console.error('[Shop/StatusEmail]', err.message));
        if (next === 'confirmed' && before.status !== 'confirmed') {
            notifySafe(req.tenant.id, { type: 'shop_order', title: `Order #${after.order_number} is paid — ready to fulfil`, body: `${after.customer_name} · ${after.delivery_label}`, url: `/admin/shop.html?order=${after.id}`, excludeUserId: req.user.id, tag: `order-${after.id}` });
        }
        res.json(await orderDetail(req.tenant, after));
    } catch (err) { fail(res, err, 'Status'); }
});

// POST /orders/:id/payment — { action: mark_paid | mark_unpaid | reject | mark_refunded, note }
router.post('/orders/:id/payment', ...staff, async (req, res) => {
    try {
        const action = String(req.body?.action || '');
        const note = shop.clean(req.body?.note, 500);
        let emailStatus = null;
        const after = await transaction(async (client) => {
            const order = await loadOrder(req, client);
            if (action === 'mark_paid') {
                if (order.status === 'cancelled') throw httpError(409, 'This order was cancelled.');
                const nextStatus = ['pending_payment', 'payment_review'].includes(order.status) ? 'confirmed' : order.status;
                const updated = await client.query(`UPDATE shop_orders SET payment_status = 'paid', paid_at = NOW(), status = $3, updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING *`, [order.id, req.tenant.id, nextStatus]);
                await logEvent(client.query.bind(client), order, { actor: 'staff', userId: req.user.id, from: order.status, to: nextStatus !== order.status ? nextStatus : null, note: note || 'Payment received', notified: nextStatus !== order.status });
                if (nextStatus !== order.status) emailStatus = 'confirmed';
                return updated.rows[0];
            }
            if (action === 'mark_unpaid') {
                const updated = await client.query(`UPDATE shop_orders SET payment_status = 'unpaid', paid_at = NULL, updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING *`, [order.id, req.tenant.id]);
                await logEvent(client.query.bind(client), order, { actor: 'staff', userId: req.user.id, note: note || 'Marked as unpaid' });
                return updated.rows[0];
            }
            if (action === 'mark_refunded') {
                if (order.payment_status !== 'paid') throw httpError(409, 'Only paid orders can be marked as refunded.');
                const updated = await client.query(`UPDATE shop_orders SET payment_status = 'refunded', updated_at = NOW() WHERE id = $1 AND tenant_id = $2 RETURNING *`, [order.id, req.tenant.id]);
                await logEvent(client.query.bind(client), order, { actor: 'staff', userId: req.user.id, note: note || 'Refunded' });
                return updated.rows[0];
            }
            if (action === 'reject') {
                if (!['payment_review', 'pending_payment'].includes(order.status)) throw httpError(409, 'There is no payment waiting for review on this order.');
                emailStatus = 'payment_rejected';
                return cancelInTransaction(client, order, { actor: 'staff', userId: req.user.id, reason: note || 'Payment could not be confirmed' });
            }
            throw httpError(400, 'Unknown payment action.');
        });
        if (emailStatus && req.body?.notify_customer !== false) emailCustomer(req.tenant, after, emailStatus, note).catch((err) => console.error('[Shop/PaymentEmail]', err.message));
        res.json(await orderDetail(req.tenant, after));
    } catch (err) { fail(res, err, 'Payment'); }
});

// POST /orders/:id/resend — email the customer their latest update again
router.post('/orders/:id/resend', ...staff, async (req, res) => {
    try {
        const order = await loadOrder(req);
        if (!order.customer_email) throw httpError(400, 'This customer has no email address.');
        const sent = await emailCustomer(req.tenant, order, order.status === 'payment_review' || order.status === 'pending_payment' ? 'confirmed' : order.status, null);
        if (sent === false) throw httpError(503, 'Email isn’t set up right now. Please try again later.');
        await logEvent(query, order, { actor: 'staff', userId: req.user.id, note: 'Update re-sent to customer', notified: true });
        res.json({ success: true });
    } catch (err) { fail(res, err, 'Resend'); }
});

// ── Background: release unpaid orders after the business's hold time ────────
async function releaseUnpaidOrders() {
    const due = await query(
        `SELECT o.id, o.tenant_id FROM shop_orders o JOIN tenants t ON t.id = o.tenant_id
         WHERE o.status = 'pending_payment'
           AND COALESCE((t.shop_settings->>'holdUnpaidHours')::int, 48) > 0
           AND o.created_at < NOW() - make_interval(hours => COALESCE((t.shop_settings->>'holdUnpaidHours')::int, 48))
         LIMIT 50`
    );
    for (const row of due.rows) {
        try {
            const cancelled = await transaction(async (client) => {
                const order = (await client.query(`SELECT * FROM shop_orders WHERE id = $1 FOR UPDATE`, [row.id])).rows[0];
                if (!order || order.status !== 'pending_payment') return null;
                return cancelInTransaction(client, order, { actor: 'system', reason: 'Payment wasn’t received in time' });
            });
            if (!cancelled) continue;
            const tenant = (await query(`SELECT * FROM tenants WHERE id = $1`, [row.tenant_id])).rows[0];
            if (!tenant) continue;
            emailCustomer(tenant, cancelled, 'cancelled', 'We didn’t receive your payment in time, so the items were released. You’re welcome to order again.').catch(console.error);
            notifySafe(tenant.id, { type: 'shop_order', title: `Unpaid order #${cancelled.order_number} released`, body: 'Payment wasn’t received in time. The items are back in stock.', url: `/admin/shop.html?order=${cancelled.id}`, tag: `order-${cancelled.id}` });
        } catch (err) { console.error('[Shop/Release]', err.message); }
    }
    return due.rows.length;
}

function startShopJobs() {
    const run = () => releaseUnpaidOrders().catch((err) => console.error('[Shop/Jobs]', err.message));
    setTimeout(run, 60 * 1000).unref?.();
    setInterval(run, 15 * 60 * 1000).unref?.();
}

router.createOrder = createOrder;
router.releaseUnpaidOrders = releaseUnpaidOrders;
router.startShopJobs = startShopJobs;
module.exports = router;
