/**
 * Cart drawer and checkout. Prices, stock and delivery fees are always
 * re-checked by the server (quote) before the order is placed.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import s from './Shop.module.css';
import { compressImage, formatMoney } from './format';
import { ProductImage } from './ShopViews';

function useEscape(onClose) {
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
}

export function CartDrawer({ cart, shop, onClose, onCheckout, onContinue }) {
  useEscape(onClose);
  const closeRef = useRef(null);
  useEffect(() => { closeRef.current?.focus(); }, []);
  const threshold = Number(shop?.freeDeliveryOver || 0);
  const remaining = threshold > 0 ? Math.max(0, threshold - cart.subtotal) : 0;
  return (
    <div className={s.overlay} role="dialog" aria-modal="true" aria-label="Your cart" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className={s.drawer}>
        <div className={s.drawerHead}>
          <h2>Your cart <span>({cart.count})</span></h2>
          <button ref={closeRef} type="button" className={s.closeInline} onClick={onClose} aria-label="Close cart">×</button>
        </div>
        {threshold > 0 && cart.count > 0 && (
          <div className={s.freeBar}>
            <p>{remaining > 0 ? <>Add <strong>{formatMoney(remaining, shop.currency)}</strong> more for free delivery</> : <>🎉 You’ve unlocked <strong>free delivery</strong></>}</p>
            <div className={s.freeTrack}><span style={{ width: `${Math.min(100, (cart.subtotal / threshold) * 100)}%` }} /></div>
          </div>
        )}
        <div className={s.drawerBody}>
          {cart.lines.length === 0 && (
            <div className={s.emptyCart}>
              <p className={s.emptyIcon} aria-hidden="true">🛒</p>
              <p>Your cart is empty.</p>
              <button type="button" className={s.secondaryBtn} onClick={onContinue}>Browse the shop</button>
            </div>
          )}
          {cart.lines.map((line) => (
            <div key={line.key} className={s.line}>
              <ProductImage src={line.image} alt="" className={s.lineImage} />
              <div className={s.lineInfo}>
                <p className={s.lineName}>{line.name}</p>
                {line.variant_label && <p className={s.lineMeta}>{line.variant_label}</p>}
                <div className={s.lineRow}>
                  <div className={`${s.stepper} ${s.stepperSmall}`}>
                    <button type="button" onClick={() => cart.setQuantity(line.key, line.quantity - 1)} aria-label={`Fewer ${line.name}`}>−</button>
                    <span>{line.quantity}</span>
                    <button type="button" onClick={() => cart.setQuantity(line.key, line.quantity + 1)} aria-label={`More ${line.name}`}>+</button>
                  </div>
                  <strong>{formatMoney(line.price * line.quantity, shop?.currency)}</strong>
                </div>
                <button type="button" className={s.removeLink} onClick={() => cart.remove(line.key)}>Remove</button>
              </div>
            </div>
          ))}
        </div>
        {cart.lines.length > 0 && (
          <div className={s.drawerFoot}>
            <div className={s.totalRow}><span>Subtotal</span><strong>{formatMoney(cart.subtotal, shop?.currency)}</strong></div>
            <p className={s.smallNote}>Delivery is calculated at checkout.</p>
            <button type="button" className={`${s.primaryBtn} ${s.fullBtn}`} onClick={onCheckout}>Checkout</button>
            <button type="button" className={`${s.secondaryBtn} ${s.fullBtn}`} onClick={onContinue}>Continue shopping</button>
          </div>
        )}
      </aside>
    </div>
  );
}

function DeliveryIcon({ option }) {
  return <span aria-hidden="true" className={s.optionIcon}>{option.kind === 'pickup' ? '🏬' : option.kind === 'station' ? '🚌' : option.international ? '✈️' : '🚚'}</span>;
}

// Wallets that only move one currency (Zelle is US$) show the converted amount too.
function walletAmount(total, shop, payment) {
  const rate = Number(shop.jmdPerUsd);
  if (!payment.currency || payment.currency === shop.currency || !(rate > 0) || !['JMD', 'USD'].includes(shop.currency)) return formatMoney(total, shop.currency);
  const converted = shop.currency === 'JMD' ? total / rate : total * rate;
  return `${formatMoney(Math.round(converted * 100) / 100, payment.currency)} (${formatMoney(total, shop.currency)})`;
}

function PaymentIcon({ method }) {
  return <span aria-hidden="true" className={s.optionIcon}>{method.icon || (method.kind === 'link' ? '💳' : method.key === 'manual' ? '🏦' : method.kind === 'receipt' ? '📲' : '💵')}</span>;
}

export function Checkout({ api, cart, shop, businessName, onClose, onDone }) {
  useEscape(onClose);
  const [customer, setCustomer] = useState({ name: '', phone: '', email: '' });
  const [deliveryKey, setDeliveryKey] = useState('');
  const [address, setAddress] = useState({ line1: '', line2: '', town: '', parish: '', station: '', country: '', directions: '' });
  const [paymentKey, setPaymentKey] = useState('');
  const [receipt, setReceipt] = useState('');
  const [note, setNote] = useState('');
  const [terms, setTerms] = useState(false);
  const [quote, setQuote] = useState(null);
  const [quoteError, setQuoteError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const itemsKey = JSON.stringify(cart.items);

  useEffect(() => {
    let active = true;
    setQuoteError('');
    api.quote(cart.items, deliveryKey || null)
      .then((q) => { if (active) setQuote(q); })
      .catch((err) => { if (active) setQuoteError(err.message); });
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, itemsKey, deliveryKey]);

  const deliveryOptions = quote?.deliveryOptions || shop.deliveryOptions || [];
  const delivery = deliveryOptions.find((d) => d.key === deliveryKey) || null;
  const payments = useMemo(() => quote?.paymentMethods || [], [quote]);
  const payment = payments.find((m) => m.key === paymentKey) || null;
  const total = quote?.total ?? cart.subtotal;
  const needsPayment = total > 0;

  useEffect(() => {
    if (paymentKey && quote && !payments.some((m) => m.key === paymentKey)) setPaymentKey('');
  }, [quote, payments, paymentKey]);

  const parishes = shop.parishes || [];
  const update = (setter) => (field) => (event) => setter((current) => ({ ...current, [field]: event.target.value }));
  const setC = update(setCustomer);
  const setA = update(setAddress);

  const onReceipt = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setError('');
    try { setReceipt(await compressImage(file)); }
    catch (err) { setError(err.message); event.target.value = ''; }
  };

  const problems = useMemo(() => {
    const list = [];
    if (!customer.name.trim()) list.push('your name');
    if (customer.phone.replace(/\D/g, '').length < 7) list.push('a phone number');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email.trim())) list.push('your email');
    if (!delivery) list.push('how you’ll get it');
    if (delivery?.kind === 'address' && (!address.line1.trim() || !address.town.trim() || (!delivery.international && !address.parish) || (delivery.international && !address.country.trim()))) list.push('your delivery address');
    if (delivery?.kind === 'station' && (!address.station.trim() || !address.parish)) list.push('where you’ll collect it');
    if (needsPayment && !payment) list.push('how you’ll pay');
    if (payment?.kind === 'receipt' && !receipt) list.push('your payment screenshot');
    if (!terms) list.push('agreement to the terms');
    return list;
  }, [customer, delivery, address, needsPayment, payment, receipt, terms]);

  const submit = async (event) => {
    event.preventDefault();
    if (problems.length) { setError(`Please add ${problems.join(', ')}.`); return; }
    setSubmitting(true);
    setError('');
    try {
      const result = await api.placeOrder({
        items: cart.items,
        delivery_key: deliveryKey,
        address,
        customer,
        payment_method: needsPayment ? paymentKey : 'none',
        receipt_image: payment?.kind === 'receipt' ? receipt : undefined,
        note,
        terms_accepted: terms
      });
      cart.clear();
      onDone(result);
    } catch (err) {
      setError(err.message);
      if (err.status === 409) api.quote(cart.items, deliveryKey || null).then(setQuote).catch(() => {});
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={s.overlay} role="dialog" aria-modal="true" aria-label="Checkout">
      <div className={s.checkout}>
        <div className={s.checkoutHead}>
          <div>
            <p className={s.eyebrow}>{businessName}</p>
            <h2>Checkout</h2>
          </div>
          <button type="button" className={s.closeInline} onClick={onClose} aria-label="Close checkout">×</button>
        </div>
        <form className={s.checkoutGrid} onSubmit={submit} noValidate>
          <div className={s.checkoutMain}>
            <section className={s.step}>
              <h3><span>1</span> Your details</h3>
              <div className={s.fields}>
                <label className={s.field}><span>Full name</span><input autoComplete="name" value={customer.name} onChange={setC('name')} maxLength={120} required /></label>
                <label className={s.field}><span>Phone / WhatsApp</span><input type="tel" autoComplete="tel" value={customer.phone} onChange={setC('phone')} maxLength={40} placeholder="876-555-0123" required /></label>
                <label className={`${s.field} ${s.fieldWide}`}><span>Email (for your receipt & updates)</span><input type="email" autoComplete="email" value={customer.email} onChange={setC('email')} maxLength={254} required /></label>
              </div>
            </section>

            <section className={s.step}>
              <h3><span>2</span> How would you like to get it?</h3>
              {quote?.pickupOnly && <p className={s.smallNote}>Something in your cart is pickup only.</p>}
              <div className={s.options} role="radiogroup" aria-label="Delivery options">
                {deliveryOptions.map((d) => (
                  <label key={d.key} className={`${s.option} ${deliveryKey === d.key ? s.optionActive : ''}`}>
                    <input type="radio" name="delivery" value={d.key} checked={deliveryKey === d.key} onChange={() => setDeliveryKey(d.key)} />
                    <DeliveryIcon option={d} />
                    <span className={s.optionText}>
                      <strong>{d.label}</strong>
                      <small>{[d.eta, d.description].filter(Boolean).join(' · ')}</small>
                    </span>
                    <span className={s.optionPrice}>{d.fee ? formatMoney(d.fee, shop.currency) : 'Free'}</span>
                  </label>
                ))}
              </div>
              {delivery?.kind === 'pickup' && shop.pickup?.address && (
                <p className={s.infoBox}>📍 <strong>Pickup at:</strong> {shop.pickup.address}{shop.pickup.hours ? ` · ${shop.pickup.hours}` : ''}{shop.pickup.instructions ? <><br />{shop.pickup.instructions}</> : null}</p>
              )}
              {delivery?.kind === 'station' && (
                <div className={s.fields}>
                  <label className={`${s.field} ${s.fieldWide}`}><span>{delivery.stationLabel || 'Where you’ll collect it'}</span><input value={address.station} onChange={setA('station')} maxLength={120} placeholder={delivery.key === 'knutsford' ? 'e.g. Mandeville office' : 'e.g. Half Way Tree bus park'} /></label>
                  <label className={s.field}><span>Parish</span><select value={address.parish} onChange={setA('parish')}><option value="">Choose parish</option>{parishes.map((p) => <option key={p}>{p}</option>)}</select></label>
                  <label className={s.field}><span>Notes for the driver (optional)</span><input value={address.directions} onChange={setA('directions')} maxLength={200} /></label>
                </div>
              )}
              {delivery?.kind === 'address' && (
                <div className={s.fields}>
                  <label className={`${s.field} ${s.fieldWide}`}><span>Street address</span><input autoComplete="address-line1" value={address.line1} onChange={setA('line1')} maxLength={150} /></label>
                  <label className={`${s.field} ${s.fieldWide}`}><span>Apartment, scheme, lot (optional)</span><input autoComplete="address-line2" value={address.line2} onChange={setA('line2')} maxLength={150} /></label>
                  <label className={s.field}><span>Town / district</span><input autoComplete="address-level2" value={address.town} onChange={setA('town')} maxLength={80} /></label>
                  {delivery.international
                    ? <label className={s.field}><span>Country</span><input autoComplete="country-name" value={address.country} onChange={setA('country')} maxLength={60} /></label>
                    : <label className={s.field}><span>Parish</span><select value={address.parish} onChange={setA('parish')}><option value="">Choose parish</option>{parishes.map((p) => <option key={p}>{p}</option>)}</select></label>}
                  <label className={`${s.field} ${s.fieldWide}`}><span>Directions / landmarks (optional)</span><input value={address.directions} onChange={setA('directions')} maxLength={200} placeholder="e.g. Green gate opposite the church" /></label>
                </div>
              )}
            </section>

            {needsPayment && (
              <section className={s.step}>
                <h3><span>3</span> How would you like to pay?</h3>
                {!delivery && <p className={s.smallNote}>Choose how you’ll get your order first. Some payment options depend on it.</p>}
                {delivery && payments.length === 0 && <p className={s.notice}>This shop isn’t taking payments online yet. Please contact {businessName} to order.</p>}
                <div className={s.options} role="radiogroup" aria-label="Payment methods">
                  {payments.map((m) => (
                    <label key={m.key} className={`${s.option} ${paymentKey === m.key ? s.optionActive : ''}`}>
                      <input type="radio" name="payment" value={m.key} checked={paymentKey === m.key} onChange={() => setPaymentKey(m.key)} />
                      <PaymentIcon method={m} />
                      <span className={s.optionText}>
                        <strong>{m.label}</strong>
                        <small>{m.kind === 'link' ? 'Pay securely on the next screen' : m.kind === 'receipt' ? 'Send the payment, then upload the confirmation' : 'Pay in cash when you get your order'}</small>
                      </span>
                    </label>
                  ))}
                </div>
                {payment?.kind === 'receipt' && (
                  <div className={s.infoBox}>
                    <p><strong>Send {walletAmount(total, shop, payment)} {payment.handle ? <>{payment.key === 'zelle' ? 'with Zelle ' : ''}to <span className={s.handle}>{payment.handle}</span></> : null}</strong>{payment.accountName ? ` (${payment.accountName})` : ''}{payment.location ? `, collected in ${payment.location}` : ''}</p>
                    {payment.key === 'remittance' && <p>Use Western Union, MoneyGram or a similar service, then upload the receipt showing the tracking number (MTCN).</p>}
                    {payment.instructions && <p className={s.preline}>{payment.instructions}</p>}
                    {payment.payLink && <p><a className={s.walletLink} href={payment.payLink} target="_blank" rel="noreferrer">Open {payment.label} to pay ↗</a></p>}
                    <label className={s.upload}>
                      <input type="file" accept="image/png,image/jpeg,image/webp" onChange={onReceipt} />
                      <span>{receipt ? '✅ Screenshot added — tap to change' : '📎 Upload your payment screenshot'}</span>
                    </label>
                    {receipt && <img src={receipt} alt="Your payment screenshot" className={s.receiptPreview} />}
                  </div>
                )}
                {payment?.kind === 'link' && <p className={s.infoBox}>After you place the order we’ll show a secure {payment.label} button to pay {formatMoney(total, shop.currency)}.</p>}
              </section>
            )}

            <section className={s.step}>
              <h3><span>{needsPayment ? 4 : 3}</span> Anything else?</h3>
              <label className={`${s.field} ${s.fieldWide}`}><span>Order note (optional)</span><textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Gift message, preferred colour, best time to call…" /></label>
              <label className={s.terms}>
                <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} />
                <span>I agree to {businessName}’s store policies{shop.policies?.returns ? ' (including returns)' : ''} and the <a href="/terms" target="_blank" rel="noreferrer">ICSS Bookings Terms</a>.</span>
              </label>
              {shop.policies?.returns && <p className={s.smallNote}>Returns: {shop.policies.returns}</p>}
            </section>
          </div>

          <aside className={s.summary}>
            <h3>Order summary</h3>
            <div className={s.summaryLines}>
              {(quote?.lines || []).map((line) => (
                <div key={`${line.product_id}${line.variant_id}`} className={s.summaryLine}>
                  <span className={s.summaryThumb}><ProductImage src={line.image_url} alt="" /><em>{line.quantity}</em></span>
                  <span className={s.summaryName}>{line.name}{line.variant_label && <small>{line.variant_label}</small>}</span>
                  <strong>{formatMoney(line.line_total, shop.currency)}</strong>
                </div>
              ))}
            </div>
            {quoteError && <p className={s.errorText}>{quoteError}</p>}
            <div className={s.totals}>
              <div><span>Subtotal</span><span>{formatMoney(quote?.subtotal ?? cart.subtotal, shop.currency)}</span></div>
              <div><span>{delivery ? delivery.label : 'Delivery'}</span><span>{!delivery ? 'Choose an option' : quote?.freeDelivery ? <span className={s.freeTag}>Free</span> : formatMoney(quote?.deliveryFee || 0, shop.currency)}</span></div>
              <div className={s.grandTotal}><span>Total</span><strong>{formatMoney(total, shop.currency)}</strong></div>
            </div>
            {error && <p className={s.errorText} role="alert">{error}</p>}
            <button type="submit" className={`${s.primaryBtn} ${s.fullBtn}`} disabled={submitting || Boolean(quoteError) || !cart.count}>
              {submitting ? 'Placing your order…' : `Place order · ${formatMoney(total, shop.currency)}`}
            </button>
            {api.demo && <p className={s.smallNote}>This is a demo store. No order is placed and no payment is taken.</p>}
            <p className={s.secureNote}>🔒 Secure checkout · Powered by ICSS Bookings</p>
          </aside>
        </form>
      </div>
    </div>
  );
}

export function OrderPlaced({ result, shop, demo, orderUrl, onClose }) {
  const { order, payment } = result;
  const pay = payment || {};
  return (
    <div className={s.overlay} role="dialog" aria-modal="true" aria-label="Order placed">
      <div className={`${s.modal} ${s.placed}`}>
        <div className={s.placedIcon} aria-hidden="true">✓</div>
        <p className={s.eyebrow}>Order #{order.order_number}</p>
        <h2 className={s.modalTitle}>Thank you, your order is in!</h2>
        {order.status === 'pending_payment' && (
          <div className={s.infoBox}>
            <p><strong>One more step:</strong> pay {formatMoney(order.total, shop.currency)} with {pay.label} to complete your order.</p>
            {pay.checkoutUrl && <a className={`${s.primaryBtn} ${s.fullBtn}`} href={demo ? undefined : pay.checkoutUrl} target="_blank" rel="noreferrer" onClick={demo ? (e) => e.preventDefault() : undefined}>Pay now with {pay.label}</a>}
            <p className={s.smallNote}>Your reference is <strong>{pay.reference}</strong>. We’ll confirm your order as soon as the payment arrives.</p>
          </div>
        )}
        {order.status === 'payment_review' && <p className={s.infoBox}>We received your {pay.label} screenshot. The shop will verify it and confirm your order by email.</p>}
        {order.status === 'confirmed' && <p className={s.infoBox}>{pay.kind === 'offline' ? `You’ll pay ${formatMoney(order.total, shop.currency)} ${pay.key === 'cash_on_pickup' ? 'when you collect your order' : 'when it’s delivered'}.` : 'Your order is confirmed.'} We’ll email you as it moves along.</p>}
        <p className={s.smallNote}>{order.customer_email ? `A receipt was sent to ${order.customer_email}.` : ''} You’ll get an email each time your order moves forward.</p>
        <div className={s.placedActions}>
          {orderUrl && <a className={`${s.secondaryBtn} ${s.fullBtn}`} href={orderUrl}>Track my order</a>}
          <button type="button" className={`${s.secondaryBtn} ${s.fullBtn}`} onClick={onClose}>Continue shopping</button>
        </div>
        {demo && <p className={s.smallNote}>Demo only. In your real store the order lands in <strong>Shop → Orders</strong> and you get a phone alert and an email to fulfil it.</p>}
      </div>
    </div>
  );
}
