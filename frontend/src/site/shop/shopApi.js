/**
 * Shop data sources. The real one talks to /api/v1/shop; the demo one prices
 * carts in the browser and simulates orders so template demos never write data.
 */
const BASE = '/api/v1/shop';

async function request(path, { slug, method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Tenant-Slug': slug, ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: res.status });
  return data;
}

export function liveShopApi(slug) {
  return {
    demo: false,
    load: () => request('/public', { slug }),
    quote: (items, deliveryKey) => request('/public/quote', { slug, method: 'POST', body: { items, delivery_key: deliveryKey || null } }),
    placeOrder: (body) => request('/public/orders', { slug, method: 'POST', body }),
    track: (token) => request('/track', { slug, headers: { 'X-Order-Token': token } }),
    markPaid: (token, reference) => request('/track/paid', { slug, method: 'POST', body: { reference }, headers: { 'X-Order-Token': token } }),
    cancel: (token, reason) => request('/track/cancel', { slug, method: 'POST', body: { reason }, headers: { 'X-Order-Token': token } })
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

export function demoShopApi(data) {
  const byId = new Map(data.products.map((p) => [p.id, p]));
  let orderNumber = 1040;
  const quote = async (items, deliveryKey) => {
    const lines = [];
    let subtotal = 0;
    for (const item of items) {
      const product = byId.get(item.product_id);
      if (!product) continue;
      const variant = product.variants.find((v) => v.id === item.variant_id);
      const unit = variant?.price ?? product.price;
      const lineTotal = round2(unit * item.quantity);
      subtotal = round2(subtotal + lineTotal);
      lines.push({ product_id: product.id, variant_id: variant?.id || null, name: product.name, variant_label: variant ? `${product.variant_label}: ${variant.label}` : null, unit_price: unit, quantity: item.quantity, line_total: lineTotal, image_url: product.images[0] });
    }
    const delivery = data.shop.deliveryOptions.find((d) => d.key === deliveryKey) || null;
    let deliveryFee = delivery ? delivery.fee : 0;
    const freeDelivery = Boolean(delivery && deliveryFee > 0 && data.shop.freeDeliveryOver && subtotal >= data.shop.freeDeliveryOver);
    if (freeDelivery) deliveryFee = 0;
    const kind = delivery?.kind;
    const paymentMethods = data.shop.paymentMethods.filter((m) => m.key !== 'cash_on_pickup' || !kind || kind === 'pickup').filter((m) => m.key !== 'cash_on_delivery' || !kind || kind !== 'pickup');
    return { lines, subtotal, deliveryFee, freeDelivery, total: round2(subtotal + deliveryFee), currency: 'JMD', deliveryOptions: data.shop.deliveryOptions, paymentMethods, pickupOnly: false };
  };
  return {
    demo: true,
    load: async () => data,
    quote,
    placeOrder: async (body) => {
      const priced = await quote(body.items, body.delivery_key);
      const method = priced.paymentMethods.find((m) => m.key === body.payment_method) || {};
      orderNumber += 1;
      const status = method.kind === 'link' ? 'pending_payment' : method.kind === 'receipt' ? 'payment_review' : 'confirmed';
      return {
        demo: true,
        order: { order_number: orderNumber, status, total: priced.total, subtotal: priced.subtotal, delivery_fee: priced.deliveryFee, currency: 'JMD', delivery_label: priced.deliveryOptions.find((d) => d.key === body.delivery_key)?.label, customer_email: body.customer?.email },
        items: priced.lines,
        payment: { key: method.key, label: method.label, kind: method.kind, checkoutUrl: method.kind === 'link' ? '#demo-payment' : null, handle: method.handle, instructions: method.instructions, reference: `ORD-${orderNumber}` }
      };
    }
  };
}
