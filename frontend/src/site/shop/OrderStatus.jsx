/**
 * /:slug/order#t=… — the customer's order page from their email.
 * Shows progress, items, delivery and payment, and lets them pay, say they
 * paid, or cancel while the order hasn't been prepared yet.
 */
import { useEffect, useState } from 'react';
import s from './Shop.module.css';
import { formatMoney, STATUS_STEPS, stepIndex } from './format';
import { ProductImage } from './ShopViews';

function readToken() {
  const hash = window.location.hash || '';
  const match = /[#&]t=([^&]+)/.exec(hash);
  return match ? decodeURIComponent(match[1]) : '';
}

export default function OrderStatus({ api, onShop }) {
  const [token] = useState(readToken);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reference, setReference] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!token) { setError('This order link is incomplete. Please open it again from your email.'); return; }
    api.track(token).then(setData).catch((err) => setError(err.message));
  }, [api, token]);

  const act = async (fn, success) => {
    setBusy(true); setMessage(''); setError('');
    try { setData(await fn()); setMessage(success); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };

  if (error && !data) return <div className={s.orderPage}><div className={s.shopContainer}><p className={s.notice}>{error}</p></div></div>;
  if (!data) return <div className={s.orderPage}><div className={s.shopContainer}><div className={s.skeleton} style={{ height: 240 }} /></div></div>;

  const { order, items, timeline, payment, pickup, canCancel, business } = data;
  const steps = order.delivery_kind === 'pickup' ? STATUS_STEPS.pickup : STATUS_STEPS.delivery;
  const current = stepIndex(order.status);
  const cancelled = order.status === 'cancelled';
  const addr = order.delivery_address || {};
  const where = order.delivery_kind === 'pickup' ? (pickup?.address || 'Collect from the business')
    : order.delivery_kind === 'station' ? `Collect at ${addr.station}${addr.parish ? `, ${addr.parish}` : ''}`
      : [addr.line1, addr.line2, addr.town, addr.parish, addr.country].filter(Boolean).join(', ');

  return (
    <div className={s.orderPage}>
      <div className={s.shopContainer}>
        <p className={s.eyebrow}>{business?.name}</p>
        <h1 className={s.shopTitle}>Order #{order.order_number}</h1>
        <p className={s.orderStatusLine}>
          <span className={`${s.statusPill} ${cancelled ? s.statusCancelled : order.status === 'completed' ? s.statusDone : ''}`}>{order.status_label}</span>
          <span>Placed {new Date(order.created_at).toLocaleDateString('en-JM', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
        </p>

        {!cancelled && (
          <ol className={s.progress} aria-label="Order progress">
            {steps.map((step, i) => (
              <li key={step.key} className={i <= current ? s.progressDone : ''} aria-current={i === current ? 'step' : undefined}>
                <span className={s.progressDot}>{i < current ? '✓' : i + 1}</span>
                <span>{step.label}</span>
              </li>
            ))}
          </ol>
        )}
        {cancelled && <p className={s.notice}>This order was cancelled{order.cancel_reason ? `: ${order.cancel_reason}` : '.'}</p>}
        {message && <p className={s.successBox} role="status">{message}</p>}
        {error && <p className={s.errorText} role="alert">{error}</p>}

        <div className={s.orderGrid}>
          <div>
            {order.status === 'pending_payment' && (
              <section className={s.orderCard}>
                <h2>Payment</h2>
                <p>Pay <strong>{formatMoney(order.total, order.currency)}</strong> with {payment.label} to complete your order. Reference: <strong>{payment.reference}</strong></p>
                {payment.checkoutUrl && <a className={`${s.primaryBtn} ${s.fullBtn}`} href={payment.checkoutUrl} target="_blank" rel="noreferrer">Pay now with {payment.label}</a>}
                {order.payment_reference
                  ? <p className={s.smallNote}>Thanks — you told the shop you paid (ref {order.payment_reference}). They’ll confirm shortly.</p>
                  : (
                    <form className={s.inlineForm} onSubmit={(e) => { e.preventDefault(); act(() => api.markPaid(token, reference), 'Thanks! We let the shop know you paid.'); }}>
                      <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={120} placeholder="Payment reference (optional)" aria-label="Payment reference" />
                      <button type="submit" className={s.secondaryBtn} disabled={busy}>I’ve paid</button>
                    </form>
                  )}
              </section>
            )}
            {order.status === 'payment_review' && <section className={s.orderCard}><h2>Payment</h2><p>Your {payment.label} receipt is being verified by the shop.</p></section>}

            <section className={s.orderCard}>
              <h2>{order.delivery_label}</h2>
              <p>{where}</p>
              {order.delivery_kind === 'pickup' && pickup?.hours && <p className={s.smallNote}>{pickup.hours}{pickup.instructions ? ` · ${pickup.instructions}` : ''}</p>}
              {order.tracking_number && <p><strong>Tracking / waybill:</strong> {order.tracking_number} {order.tracking_url && <a href={order.tracking_url} target="_blank" rel="noreferrer">Track it →</a>}</p>}
            </section>

            {timeline?.length > 0 && (
              <section className={s.orderCard}>
                <h2>Updates</h2>
                <ul className={s.timeline}>
                  {[...timeline].reverse().map((t, i) => (
                    <li key={`${t.at}${i}`}><strong>{t.label}</strong><span>{new Date(t.at).toLocaleString('en-JM', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>{t.note && <p>{t.note}</p>}</li>
                  ))}
                </ul>
              </section>
            )}

            {canCancel && (
              <section className={s.orderCard}>
                {!cancelling
                  ? <button type="button" className={s.removeLink} onClick={() => setCancelling(true)}>Need to cancel this order?</button>
                  : (
                    <form onSubmit={(e) => { e.preventDefault(); act(() => api.cancel(token, reason), 'Your order was cancelled.'); setCancelling(false); }}>
                      <label className={`${s.field} ${s.fieldWide}`}><span>Reason (optional)</span><input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} /></label>
                      <div className={s.inlineForm}>
                        <button type="submit" className={s.dangerBtn} disabled={busy}>Cancel order</button>
                        <button type="button" className={s.secondaryBtn} onClick={() => setCancelling(false)}>Keep it</button>
                      </div>
                    </form>
                  )}
              </section>
            )}
          </div>

          <aside className={s.summary}>
            <h3>Items</h3>
            <div className={s.summaryLines}>
              {items.map((line, i) => (
                <div key={`${line.name}${i}`} className={s.summaryLine}>
                  <span className={s.summaryThumb}><ProductImage src={line.image_url} alt="" /><em>{line.quantity}</em></span>
                  <span className={s.summaryName}>{line.name}{line.variant_label && <small>{line.variant_label}</small>}</span>
                  <strong>{formatMoney(line.line_total, order.currency)}</strong>
                </div>
              ))}
            </div>
            <div className={s.totals}>
              <div><span>Subtotal</span><span>{formatMoney(order.subtotal, order.currency)}</span></div>
              <div><span>{order.delivery_label}</span><span>{order.delivery_fee ? formatMoney(order.delivery_fee, order.currency) : 'Free'}</span></div>
              <div className={s.grandTotal}><span>Total</span><strong>{formatMoney(order.total, order.currency)}</strong></div>
              <div><span>Payment</span><span>{order.payment_label} · {order.payment_status === 'paid' ? 'Paid' : order.payment_status === 'refunded' ? 'Refunded' : 'Not paid yet'}</span></div>
            </div>
            {(business?.phone || business?.email) && <p className={s.smallNote}>Questions? {business.phone && <a href={`tel:${business.phone.replace(/[^+0-9]/g, '')}`}>{business.phone}</a>}{business.phone && business.email ? ' · ' : ''}{business.email && <a href={`mailto:${business.email}`}>{business.email}</a>}</p>}
            {onShop && <button type="button" className={`${s.secondaryBtn} ${s.fullBtn}`} onClick={onShop}>Back to the shop</button>}
          </aside>
        </div>
      </div>
    </div>
  );
}
