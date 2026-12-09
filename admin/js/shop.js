/* ICSS Admin — Shop: orders, products, delivery & payment settings.
   No inline handlers (CSP): everything is wired with addEventListener. */
(function () {
    'use strict';

    const API = '/api/v1/shop';
    const el = (id) => document.getElementById(id);
    const state = {
        settings: null, meta: null, products: [], summary: null,
        orderStatus: 'open', orderQuery: '', orderOffset: 0, orderTotal: 0, pageSize: 25,
        editing: null, photos: [], variants: [], currentOrder: null, saving: false
    };

    // ── Small DOM helpers ───────────────────────────────────────────────────
    function h(tag, attrs = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs || {})) {
            if (value === null || value === undefined || value === false) continue;
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key === 'dataset') Object.assign(node.dataset, value);
            else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
            else if (value === true) node.setAttribute(key, '');
            else node.setAttribute(key, value);
        }
        for (const child of children.flat()) {
            if (child === null || child === undefined || child === false) continue;
            node.append(child instanceof Node ? child : document.createTextNode(String(child)));
        }
        return node;
    }
    const currency = () => state.settings?.currency || state.summary?.currency || 'JMD';
    function money(value, code = currency()) {
        const n = Number(value) || 0;
        const symbol = code === 'USD' ? 'US$' : code === 'JMD' ? 'J$' : `${code} `;
        return `${symbol}${n.toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
    }
    function when(value) {
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) return '';
        return d.toLocaleString('en-JM', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }
    function ago(value) {
        const mins = Math.round((Date.now() - new Date(value).getTime()) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return `${mins} min ago`;
        const hours = Math.round(mins / 60);
        if (hours < 24) return `${hours} h ago`;
        return when(value);
    }
    const isOwner = () => getUser()?.role === 'tenant_admin';
    const STATUS_TONE = {
        pending_payment: 'wait', payment_review: 'warn', confirmed: 'go', processing: 'go',
        ready_for_pickup: 'ready', shipped: 'ready', completed: 'done', cancelled: 'off'
    };
    const DELIVERY_ICON = { pickup: '🏪', address: '🚚', station: '🚌' };

    function openModal(id) { el(id).classList.add('open'); document.body.style.overflow = 'hidden'; }
    function closeModal(id) {
        el(id).classList.remove('open');
        if (!document.querySelector('.modal-overlay.open')) document.body.style.overflow = '';
        if (id === 'orderModal') {
            state.currentOrder = null;
            const url = new URL(location.href);
            if (url.searchParams.has('order')) { url.searchParams.delete('order'); history.replaceState(null, '', url); }
        }
    }

    async function download(path, filename) {
        const response = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${getToken()}`, 'X-Tenant-Slug': getTenantSlug() } });
        if (!response.ok) {
            let message = 'Download failed.';
            try { message = (await response.json()).error || message; } catch { /* not JSON */ }
            throw new Error(message);
        }
        const url = URL.createObjectURL(await response.blob());
        const a = h('a', { href: url, download: filename });
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    // ── Tabs ────────────────────────────────────────────────────────────────
    function showTab(name, { push = true } = {}) {
        document.querySelectorAll('.shop-tab').forEach((tab) => {
            const on = tab.dataset.tab === name;
            tab.classList.toggle('active', on);
            tab.setAttribute('aria-selected', String(on));
        });
        document.querySelectorAll('.shop-panel').forEach((panel) => { panel.hidden = panel.id !== `panel-${name}`; });
        if (push) {
            const url = new URL(location.href);
            url.searchParams.set('tab', name);
            url.searchParams.delete('product');
            history.replaceState(null, '', url);
        }
    }

    // ── Summary ─────────────────────────────────────────────────────────────
    async function loadSummary() {
        try {
            const data = await apiFetch(`${API}/orders/summary`);
            state.summary = data;
            const by = data.byStatus || {};
            el('statToFulfil').textContent = (by.confirmed || 0) + (by.processing || 0);
            el('statReview').textContent = by.payment_review || 0;
            el('statAwaiting').textContent = by.pending_payment || 0;
            el('statToday').textContent = money(data.salesToday, data.currency);
            el('statMonth').textContent = money(data.salesMonth, data.currency);
            el('statMonthLabel').textContent = `This month · ${data.ordersMonth} order${data.ordersMonth === 1 ? '' : 's'}`;
            el('ordersTabCount').textContent = data.open ? String(data.open) : '';
            document.querySelector('.shop-stat-warn').classList.toggle('has-items', (by.payment_review || 0) > 0);
            const bar = el('lowStockBar');
            bar.replaceChildren();
            if (data.lowStock?.length) {
                bar.hidden = false;
                bar.append(h('strong', { text: '⚠️ Running low: ' }));
                data.lowStock.slice(0, 6).forEach((item, i) => {
                    if (i) bar.append(', ');
                    bar.append(h('button', { type: 'button', class: 'link-btn', text: `${item.name} (${item.left === 0 ? 'sold out' : `${item.left} left`})`, onclick: () => { showTab('products'); openProduct(state.products.find((p) => p.id === item.id)); } }));
                });
                if (data.lowStock.length > 6) bar.append(` and ${data.lowStock.length - 6} more`);
            } else bar.hidden = true;
        } catch (err) { showToast(err.message, 'error'); }
    }

    // ── Orders ──────────────────────────────────────────────────────────────
    async function loadOrders() {
        const list = el('orderList');
        list.setAttribute('aria-busy', 'true');
        try {
            const params = new URLSearchParams({ status: state.orderStatus, limit: String(state.pageSize), offset: String(state.orderOffset) });
            if (state.orderQuery) params.set('q', state.orderQuery);
            const data = await apiFetch(`${API}/orders?${params}`);
            state.orderTotal = data.total;
            list.replaceChildren();
            if (!data.orders.length) {
                const emptyText = state.orderQuery ? 'No orders match your search.'
                    : state.orderStatus === 'open' ? (state.settings?.enabled ? 'No open orders right now. New orders will show up here, and you’ll get an alert and an email the moment one comes in.' : 'No orders yet. Switch your shop on in “Delivery, payments & settings” when you’re ready to start selling.')
                    : 'No orders with this status.';
                list.append(h('div', { class: 'empty-state shop-empty' }, h('div', { class: 'shop-empty-icon', text: '🛍️' }), h('p', { text: emptyText })));
            }
            data.orders.forEach((order) => list.append(orderRow(order)));
            const from = data.total ? state.orderOffset + 1 : 0;
            el('ordersPageInfo').textContent = data.total ? `${from}–${Math.min(state.orderOffset + state.pageSize, data.total)} of ${data.total}` : '';
            el('ordersPrev').disabled = state.orderOffset === 0;
            el('ordersNext').disabled = state.orderOffset + state.pageSize >= data.total;
            el('ordersPrev').parentElement.hidden = data.total <= state.pageSize;
        } catch (err) {
            list.replaceChildren(h('p', { class: 'shop-error', text: err.message }));
        } finally { list.removeAttribute('aria-busy'); }
    }

    function orderRow(order) {
        const tone = STATUS_TONE[order.status] || 'wait';
        const where = order.delivery_kind === 'pickup' ? 'Pickup' : [order.delivery_label, order.delivery_address?.parish].filter(Boolean).join(' · ');
        return h('button', { type: 'button', class: `order-row tone-${tone}`, onclick: () => openOrder(order.id) },
            h('span', { class: 'order-row-num' }, h('strong', { text: `#${order.order_number}` }), h('small', { text: ago(order.created_at) })),
            h('span', { class: 'order-row-main' },
                h('strong', { text: order.customer_name }),
                h('small', { text: `${order.item_count} item${order.item_count === 1 ? '' : 's'} · ${order.item_names || ''}` })),
            h('span', { class: 'order-row-delivery' }, h('span', { 'aria-hidden': 'true', text: DELIVERY_ICON[order.delivery_kind] || '📦' }), h('small', { text: where })),
            h('span', { class: 'order-row-pay' },
                h('strong', { text: money(order.total, order.currency) }),
                h('small', { class: `pay-${order.payment_status}`, text: `${order.payment_label} · ${order.payment_status === 'paid' ? 'Paid' : order.payment_status === 'pending' ? 'To verify' : order.payment_status === 'refunded' ? 'Refunded' : order.payment_status === 'rejected' ? 'Rejected' : 'Unpaid'}` })),
            h('span', { class: `status-pill tone-${tone}`, text: order.status_label }));
    }

    async function openOrder(id) {
        el('orderBody').replaceChildren(h('p', { class: 'shop-hint', text: 'Loading order…' }));
        el('orderTitle').textContent = 'Order';
        openModal('orderModal');
        try {
            const data = await apiFetch(`${API}/orders/${encodeURIComponent(id)}`);
            renderOrder(data);
            const url = new URL(location.href);
            url.searchParams.set('order', id);
            history.replaceState(null, '', url);
        } catch (err) {
            el('orderBody').replaceChildren(h('p', { class: 'shop-error', text: err.message }));
        }
    }

    function addressLines(order) {
        const a = order.delivery_address || {};
        if (order.delivery_kind === 'pickup') {
            const p = state.settings?.pickup || {};
            return [p.address ? `Collect from: ${p.address}` : 'Customer collects from you'];
        }
        return [a.station && `Collect at: ${a.station}`, a.line1, a.line2, [a.town, a.parish].filter(Boolean).join(', '), a.country && a.country !== 'Jamaica' ? [a.country, a.postcode].filter(Boolean).join(' ') : '', a.directions && `Directions: ${a.directions}`].filter(Boolean);
    }

    function renderOrder(data) {
        const { order, items, events, transitions, payment, trackUrl } = data;
        state.currentOrder = data;
        el('orderTitle').textContent = `Order #${order.order_number}`;
        const tone = STATUS_TONE[order.status] || 'wait';
        const body = el('orderBody');
        body.replaceChildren();

        // Headline + next action
        const next = transitions.filter((t) => t.status !== 'cancelled');
        const head = h('div', { class: 'od-head' },
            h('span', { class: `status-pill tone-${tone}`, text: order.status_label }),
            h('small', { text: `Placed ${when(order.created_at)}${order.source === 'staff' ? ' · recorded by your team' : ' · online'}` }));
        body.append(head);

        const guidance = {
            pending_payment: 'The customer chose to pay online and hasn’t paid yet. You’ll get an alert if they tell us they’ve paid. Check your gateway, then mark it paid.',
            payment_review: 'The customer uploaded a payment screenshot. Check that the money is in your account, then approve or reject it.',
            confirmed: 'Ready for you to pack. Move it along as you go and the customer is updated by email each step.',
            processing: order.delivery_kind === 'pickup' ? 'When it’s packed, mark it ready for pickup so the customer knows to come.' : 'When you send it off, mark it sent and add the waybill or tracking number if there is one.',
            ready_for_pickup: 'Waiting for the customer to collect. Mark it complete once they have it.',
            shipped: 'On its way. Mark it complete when the customer has it.',
            completed: 'All done.',
            cancelled: order.cancel_reason ? `Cancelled: ${order.cancel_reason}` : 'This order was cancelled. Stock was returned.'
        }[order.status];
        if (guidance) body.append(h('p', { class: `od-guide tone-${tone}`, text: guidance }));

        // Payment review actions come first: they block everything else.
        const actions = h('div', { class: 'od-actions' });
        if (order.status === 'payment_review') {
            actions.append(
                h('button', { type: 'button', class: 'btn btn-success', text: '✓ Payment received', onclick: () => paymentAction('mark_paid') }),
                h('button', { type: 'button', class: 'btn btn-secondary', text: 'Reject payment', onclick: () => paymentAction('reject') }));
        } else if (order.status === 'pending_payment') {
            actions.append(h('button', { type: 'button', class: 'btn btn-success', text: '✓ Mark as paid', onclick: () => paymentAction('mark_paid') }));
        } else {
            next.forEach((t, i) => actions.append(h('button', { type: 'button', class: `btn ${i === 0 ? 'btn-primary' : 'btn-secondary'}`, text: actionLabel(t.status, order), onclick: () => changeStatus(t.status) })));
        }
        if (actions.childNodes.length) body.append(actions);

        // Customer + delivery
        const grid = h('div', { class: 'od-grid' });
        grid.append(h('section', { class: 'od-card' },
            h('h3', { text: 'Customer' }),
            h('p', {}, h('strong', { text: order.customer_name })),
            h('p', {}, h('a', { href: `tel:${order.customer_phone}`, text: order.customer_phone }), ' · ', h('a', { href: `https://wa.me/${String(order.customer_phone).replace(/\D/g, '').replace(/^(\d{7})$/, '1876$1')}`, target: '_blank', rel: 'noopener', text: 'WhatsApp' })),
            order.customer_email ? h('p', {}, h('a', { href: `mailto:${order.customer_email}`, text: order.customer_email })) : null,
            order.customer_note ? h('p', { class: 'od-note', text: `“${order.customer_note}”` }) : null));
        grid.append(h('section', { class: 'od-card' },
            h('h3', { text: `${DELIVERY_ICON[order.delivery_kind] || '📦'} ${order.delivery_label}` }),
            ...addressLines(order).map((line) => h('p', { text: line })),
            order.tracking_number ? h('p', {}, 'Tracking: ', order.tracking_url ? h('a', { href: order.tracking_url, target: '_blank', rel: 'noopener', text: order.tracking_number }) : h('strong', { text: order.tracking_number })) : null));
        body.append(grid);

        // Items
        const table = h('table', { class: 'od-items' },
            h('tbody', {}, ...items.map((item) => h('tr', {},
                h('td', {}, h('strong', { text: item.name }), item.variant_label ? h('small', { text: item.variant_label }) : null, item.sku ? h('small', { text: `SKU ${item.sku}` }) : null),
                h('td', { class: 'num', text: `× ${item.quantity}` }),
                h('td', { class: 'num', text: money(item.line_total, order.currency) })))),
            h('tfoot', {},
                h('tr', {}, h('td', { colspan: '2', text: 'Subtotal' }), h('td', { class: 'num', text: money(order.subtotal, order.currency) })),
                h('tr', {}, h('td', { colspan: '2', text: order.delivery_label }), h('td', { class: 'num', text: order.delivery_fee ? money(order.delivery_fee, order.currency) : 'Free' })),
                h('tr', { class: 'od-total' }, h('td', { colspan: '2', text: 'Total' }), h('td', { class: 'num', text: money(order.total, order.currency) }))));
        body.append(h('section', { class: 'od-card od-wide' }, h('h3', { text: 'Items' }), table));

        // Payment
        const payStatus = { paid: 'Paid', pending: 'Screenshot to verify', unpaid: 'Not paid yet', refunded: 'Refunded', rejected: 'Rejected' }[order.payment_status] || order.payment_status;
        const pay = h('section', { class: 'od-card od-wide' },
            h('h3', { text: 'Payment' }),
            h('p', {}, h('strong', { text: payment.label }), ' · ', h('span', { class: `pay-${order.payment_status}`, text: payStatus }), order.paid_at ? ` · ${when(order.paid_at)}` : ''),
            h('p', { class: 'shop-hint', text: `Reference: ${payment.reference}${order.payment_reference ? ` · Customer’s reference: ${order.payment_reference}` : ''}` }));
        const payButtons = h('div', { class: 'od-inline-actions' });
        if (order.has_receipt) payButtons.append(h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '🧾 View payment screenshot', onclick: viewReceipt }));
        if (order.status !== 'cancelled' && !['payment_review', 'pending_payment'].includes(order.status)) {
            if (order.payment_status !== 'paid') payButtons.append(h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Mark paid', onclick: () => paymentAction('mark_paid') }));
            if (order.payment_status === 'paid') payButtons.append(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Mark refunded', onclick: () => paymentAction('mark_refunded') }));
        }
        if (order.status === 'cancelled' && order.payment_status === 'paid') payButtons.append(h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Mark refunded', onclick: () => paymentAction('mark_refunded') }));
        if (payButtons.childNodes.length) pay.append(payButtons);
        body.append(pay);

        // Fulfilment details (notes + tracking)
        if (order.status !== 'cancelled') {
            const form = h('form', { class: 'od-card od-wide od-form' },
                h('h3', { text: 'Fulfilment notes' }),
                order.delivery_kind !== 'pickup' ? h('div', { class: 'shop-grid-2' },
                    h('div', { class: 'form-group' }, h('label', { for: 'od_tracking', text: 'Waybill / tracking number' }), h('input', { id: 'od_tracking', maxlength: '80', value: order.tracking_number || '', placeholder: 'e.g. Knutsford waybill KE-48213' })),
                    h('div', { class: 'form-group' }, h('label', { for: 'od_trackingUrl', text: 'Tracking link (optional)' }), h('input', { id: 'od_trackingUrl', type: 'url', maxlength: '500', value: order.tracking_url || '', placeholder: 'https://' }))) : null,
                h('div', { class: 'form-group' }, h('label', { for: 'od_note', text: 'Private note for your team' }), h('textarea', { id: 'od_note', rows: '2', maxlength: '1000', placeholder: 'Only your team sees this.' }, order.staff_note || '')),
                h('div', { class: 'od-inline-actions' }, h('button', { type: 'submit', class: 'btn btn-secondary btn-sm', text: 'Save notes' })));
            form.addEventListener('submit', saveOrderNotes);
            body.append(form);
        }

        // Timeline
        if (events.length) {
            body.append(h('section', { class: 'od-card od-wide' }, h('h3', { text: 'History' }),
                h('ol', { class: 'od-timeline' }, ...events.map((e) => h('li', {},
                    h('strong', { text: e.to_status ? (eventLabel(e.to_status)) : (e.note || 'Update') }),
                    h('small', { text: `${when(e.created_at)} · ${e.actor === 'customer' ? 'Customer' : e.actor === 'system' ? 'Automatic' : (e.actor_name || 'Your team')}${e.customer_notified ? ' · customer emailed' : ''}` }),
                    e.to_status && e.note ? h('p', { text: e.note }) : null)))));
        }

        // Footer tools
        const tools = h('div', { class: 'od-tools' },
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '⬇ Invoice PDF', onclick: async (ev) => { ev.currentTarget.disabled = true; try { await download(`/orders/${order.id}/invoice.pdf`, `order-${order.order_number}.pdf`); } catch (err) { showToast(err.message, 'error'); } finally { ev.target.disabled = false; } } }),
            order.customer_email ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '✉ Resend latest email', onclick: resendEmail }) : null,
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: '🔗 Copy tracking link', onclick: async () => { try { await navigator.clipboard.writeText(trackUrl); showToast('Tracking link copied — send it to the customer.', 'success'); } catch { prompt('Copy this link:', trackUrl); } } }),
            transitions.some((t) => t.status === 'cancelled') ? h('button', { type: 'button', class: 'btn btn-danger btn-sm', text: 'Cancel order', onclick: () => changeStatus('cancelled') }) : null);
        body.append(tools);
    }

    function eventLabel(status) {
        return { pending_payment: 'Order placed — awaiting payment', payment_review: 'Order placed — payment to verify', confirmed: 'Confirmed', processing: 'Packing', ready_for_pickup: 'Ready for pickup', shipped: 'Sent', completed: 'Completed', cancelled: 'Cancelled' }[status] || status;
    }
    function actionLabel(status, order) {
        return { processing: 'Start packing', ready_for_pickup: 'Ready for pickup', shipped: order.delivery_kind === 'station' ? 'Sent to collection point' : 'Mark as sent', completed: order.delivery_kind === 'pickup' ? 'Collected — complete' : 'Delivered — complete', confirmed: 'Confirm order' }[status] || status;
    }

    function askNote({ title, message, placeholder, required = false, confirmLabel = 'Confirm', danger = false, extra = null, notify = true }) {
        return new Promise((resolve) => {
            const overlay = h('div', { class: 'modal-overlay open shop-ask' });
            const textarea = h('textarea', { rows: '3', maxlength: '500', placeholder: placeholder || 'Optional note for the customer' });
            const notifyBox = h('input', { type: 'checkbox', checked: true });
            const error = h('p', { class: 'shop-error', hidden: true });
            const close = (value) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(value); };
            const onKey = (e) => { if (e.key === 'Escape') close(null); };
            const submit = () => {
                const note = textarea.value.trim();
                if (required && !note) { error.textContent = 'Please add a short reason.'; error.hidden = false; return; }
                const extras = {};
                extra?.querySelectorAll('input').forEach((input) => { extras[input.name] = input.value.trim(); });
                close({ note, notify: notifyBox.checked, ...extras });
            };
            overlay.append(h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
                h('div', { class: 'modal-header' }, h('h2', { class: 'modal-title', text: title }), h('button', { type: 'button', class: 'modal-close', 'aria-label': 'Close', text: '✕', onclick: () => close(null) })),
                message ? h('p', { class: 'shop-hint', text: message }) : null,
                extra,
                h('div', { class: 'form-group' }, h('label', { text: required ? 'Reason (sent to the customer)' : 'Message to the customer (optional)' }), textarea),
                notify ? h('label', { class: 'shop-check' }, notifyBox, h('span', { text: 'Email the customer about this update' })) : null,
                error,
                h('div', { class: 'modal-footer' },
                    h('button', { type: 'button', class: 'btn btn-secondary', text: 'Back', onclick: () => close(null) }),
                    h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: confirmLabel, onclick: submit }))));
            overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
            document.addEventListener('keydown', onKey);
            document.body.append(overlay);
            textarea.focus();
        });
    }

    async function changeStatus(status) {
        const data = state.currentOrder;
        if (!data) return;
        const order = data.order;
        let extra = null;
        if (status === 'shipped') {
            extra = h('div', { class: 'shop-grid-2' },
                h('div', { class: 'form-group' }, h('label', { text: 'Waybill / tracking number (optional)' }), h('input', { name: 'tracking_number', maxlength: '80', value: order.tracking_number || '' })),
                h('div', { class: 'form-group' }, h('label', { text: 'Tracking link (optional)' }), h('input', { name: 'tracking_url', type: 'url', maxlength: '500', value: order.tracking_url || '', placeholder: 'https://' })));
        }
        const copy = {
            cancelled: { title: `Cancel order #${order.order_number}?`, message: 'Items go back into stock. If the customer already paid, remember to refund them.', required: true, confirmLabel: 'Cancel order', danger: true },
            shipped: { title: 'Mark as sent', message: order.delivery_kind === 'station' ? `The customer will be told to collect it at: ${order.delivery_address?.station || 'their collection point'}.` : 'The customer gets an email that it’s on the way.', confirmLabel: 'Mark as sent' },
            ready_for_pickup: { title: 'Ready for pickup', message: 'The customer gets an email with your pickup address and hours.', confirmLabel: 'Notify customer' },
            completed: { title: 'Complete this order', message: ['cash_on_pickup', 'cash_on_delivery', 'in_person'].includes(order.payment_mode) && order.payment_status !== 'paid' ? 'This will also mark the cash payment as received.' : 'Nice work! The customer gets a thank-you email.', confirmLabel: 'Complete order' },
            processing: { title: 'Start packing', message: 'Lets the customer know their order is being prepared.', confirmLabel: 'Start packing' }
        }[status] || { title: 'Update order', confirmLabel: 'Update' };
        const answer = await askNote({ ...copy, extra, notify: Boolean(order.customer_email) });
        if (!answer) return;
        try {
            const updated = await apiFetch(`${API}/orders/${order.id}/status`, { method: 'POST', body: { status, note: answer.note, notify_customer: answer.notify, tracking_number: answer.tracking_number, tracking_url: answer.tracking_url } });
            renderOrder(updated);
            showToast(`Order #${order.order_number}: ${updated.order.status_label}`, 'success');
            refreshAfterChange();
        } catch (err) { showToast(err.message, 'error'); }
    }

    async function paymentAction(action) {
        const order = state.currentOrder?.order;
        if (!order) return;
        let note = '';
        if (action === 'reject') {
            const answer = await askNote({ title: 'Reject this payment?', message: 'The order is cancelled, items go back into stock and the customer is told why.', required: true, confirmLabel: 'Reject payment', danger: true, notify: false });
            if (!answer) return;
            note = answer.note;
        } else if (action === 'mark_refunded') {
            const answer = await askNote({ title: 'Mark as refunded', message: 'Record that you’ve sent the money back. This doesn’t move any money by itself.', confirmLabel: 'Mark refunded', notify: false });
            if (!answer) return;
            note = answer.note;
        }
        try {
            const updated = await apiFetch(`${API}/orders/${order.id}/payment`, { method: 'POST', body: { action, note } });
            renderOrder(updated);
            showToast(action === 'mark_paid' ? 'Payment recorded — order is ready to fulfil.' : action === 'reject' ? 'Payment rejected and the customer was told.' : 'Payment updated.', 'success');
            refreshAfterChange();
        } catch (err) { showToast(err.message, 'error'); }
    }

    async function saveOrderNotes(event) {
        event.preventDefault();
        const order = state.currentOrder?.order;
        if (!order) return;
        const body = { staff_note: el('od_note').value };
        if (el('od_tracking')) { body.tracking_number = el('od_tracking').value; body.tracking_url = el('od_trackingUrl').value; }
        try {
            const updated = await apiFetch(`${API}/orders/${order.id}`, { method: 'PATCH', body });
            renderOrder(updated);
            showToast('Saved.', 'success');
        } catch (err) { showToast(err.message, 'error'); }
    }

    async function viewReceipt() {
        const order = state.currentOrder?.order;
        try {
            const data = await apiFetch(`${API}/orders/${order.id}/receipt`);
            el('receiptImage').src = data.receipt;
            openModal('receiptModal');
        } catch (err) { showToast(err.message, 'error'); }
    }

    async function resendEmail() {
        const order = state.currentOrder?.order;
        try {
            await apiFetch(`${API}/orders/${order.id}/resend`, { method: 'POST' });
            showToast(`Email sent to ${order.customer_email}.`, 'success');
        } catch (err) { showToast(err.message, 'error'); }
    }

    function refreshAfterChange() { loadSummary(); loadOrders(); loadProducts({ quiet: true }); }

    // ── Products ────────────────────────────────────────────────────────────
    async function loadProducts({ quiet = false } = {}) {
        try {
            const data = await apiFetch(`${API}/products`);
            state.products = data.products;
            el('productsTabCount').textContent = data.products.length ? String(data.products.length) : '';
            renderProducts();
        } catch (err) { if (!quiet) showToast(err.message, 'error'); }
    }

    function stockText(p) {
        if (p.total_stock === null) return 'Not tracking stock';
        if (p.total_stock === 0) return 'Sold out';
        return `${p.total_stock} in stock`;
    }

    function renderProducts() {
        const list = el('productList');
        const q = el('productSearch').value.trim().toLowerCase();
        const products = state.products.filter((p) => !q || `${p.name} ${p.category} ${p.sku}`.toLowerCase().includes(q));
        list.replaceChildren();
        if (!state.products.length) {
            list.append(h('div', { class: 'empty-state shop-empty' },
                h('div', { class: 'shop-empty-icon', text: '📦' }),
                h('h3', { text: 'Add your first product' }),
                h('p', { text: 'Hair bundles, care products, gift cards, merch — anything you sell. Add photos, a price and how many you have.' }),
                h('button', { type: 'button', class: 'btn btn-primary', text: '+ Add product', onclick: () => openProduct(null) })));
            return;
        }
        if (!products.length) { list.append(h('p', { class: 'shop-hint', text: 'No products match your search.' })); return; }
        products.forEach((p, index) => {
            const low = p.total_stock !== null && p.total_stock <= (p.low_stock_threshold || 0);
            const activeInput = h('input', { type: 'checkbox', checked: p.active, 'aria-label': `Show ${p.name} on my website` });
            activeInput.addEventListener('change', () => quickUpdate(p, { active: activeInput.checked }, activeInput.checked ? `${p.name} is on your website.` : `${p.name} is hidden.`));
            const card = h('article', { class: `product-card${p.active ? '' : ' is-hidden'}` },
                h('button', { type: 'button', class: 'product-card-img', 'aria-label': `Edit ${p.name}`, onclick: () => openProduct(p) },
                    p.images?.[0] ? h('img', { src: p.images[0], alt: '', loading: 'lazy' }) : h('span', { class: 'product-card-noimg', text: '📷' }),
                    p.featured ? h('span', { class: 'product-badge', text: '★ Featured' }) : null,
                    !p.active ? h('span', { class: 'product-badge product-badge-off', text: 'Hidden' }) : null),
                h('div', { class: 'product-card-body' },
                    h('button', { type: 'button', class: 'product-card-name', text: p.name, onclick: () => openProduct(p) }),
                    h('p', { class: 'product-card-meta' },
                        h('strong', { text: money(p.price) }),
                        p.compare_at_price ? h('s', { text: money(p.compare_at_price) }) : null,
                        p.variants?.length ? h('span', { text: `${p.variants.length} ${p.variant_label || 'option'}${p.variants.length === 1 ? '' : 's'}` }) : null),
                    h('p', { class: `product-card-stock${p.total_stock === 0 ? ' is-out' : low ? ' is-low' : ''}`, text: `${stockText(p)}${p.sold ? ` · ${p.sold} sold` : ''}` }),
                    h('div', { class: 'product-card-actions' },
                        h('label', { class: 'mini-switch' }, activeInput, h('span', { class: 'mini-switch-ui', 'aria-hidden': 'true' }), h('span', { text: 'On website' })),
                        h('span', { class: 'shop-spacer' }),
                        h('button', { type: 'button', class: 'icon-btn', title: 'Move up', 'aria-label': `Move ${p.name} up`, disabled: index === 0 || Boolean(q), text: '↑', onclick: () => moveProduct(p, -1) }),
                        h('button', { type: 'button', class: 'icon-btn', title: 'Move down', 'aria-label': `Move ${p.name} down`, disabled: index === products.length - 1 || Boolean(q), text: '↓', onclick: () => moveProduct(p, 1) }),
                        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', text: 'Edit', onclick: () => openProduct(p) }))));
            list.append(card);
        });
    }

    async function quickUpdate(product, patch, message) {
        try {
            const data = await apiFetch(`${API}/products/${product.id}`, { method: 'PATCH', body: patch });
            Object.assign(product, data.product);
            renderProducts();
            showToast(message, 'success');
        } catch (err) { showToast(err.message, 'error'); renderProducts(); }
    }

    async function moveProduct(product, delta) {
        const ids = state.products.map((p) => p.id);
        const from = ids.indexOf(product.id);
        const to = from + delta;
        if (to < 0 || to >= ids.length) return;
        [state.products[from], state.products[to]] = [state.products[to], state.products[from]];
        renderProducts();
        try { await apiFetch(`${API}/products/reorder`, { method: 'POST', body: { ids: state.products.map((p) => p.id) } }); }
        catch (err) { showToast(err.message, 'error'); loadProducts(); }
    }

    function openProduct(product) {
        state.editing = product || null;
        const p = product || { price: '', track_inventory: true, stock_quantity: 1, low_stock_threshold: 3, active: true, featured: false, pickup_only: false, variants: [], images: [], max_per_order: 0 };
        el('productTitle').textContent = product ? 'Edit product' : 'Add product';
        el('p_name').value = p.name || '';
        el('p_category').value = p.category || '';
        el('p_description').value = p.description || '';
        el('p_price').value = p.price ?? '';
        el('p_compare').value = p.compare_at_price ?? '';
        el('p_track').checked = p.track_inventory !== false;
        el('p_stock').value = p.stock_quantity ?? 0;
        el('p_low').value = p.low_stock_threshold ?? 3;
        el('p_max').value = p.max_per_order || 0;
        el('p_sku').value = p.sku || '';
        el('p_active').checked = p.active !== false;
        el('p_featured').checked = Boolean(p.featured);
        el('p_pickupOnly').checked = Boolean(p.pickup_only);
        el('p_variantLabel').value = p.variant_label || '';
        state.photos = [...(p.images || [])];
        state.variants = (p.variants || []).map((v) => ({ ...v }));
        el('deleteProductBtn').hidden = !product;
        el('productError').hidden = true;
        el('photoStatus').textContent = '';
        const categories = [...new Set(state.products.map((x) => x.category).filter(Boolean))];
        el('categoryOptions').replaceChildren(...categories.map((c) => h('option', { value: c })));
        renderPhotos();
        renderVariants();
        syncStockFields();
        openModal('productModal');
        el('p_name').focus();
        if (product) {
            const url = new URL(location.href);
            url.searchParams.set('product', product.id);
            history.replaceState(null, '', url);
        }
    }

    function syncStockFields() {
        const track = el('p_track').checked;
        const hasVariants = state.variants.length > 0;
        el('stockFields').hidden = !track;
        el('p_stock').closest('.form-group').hidden = hasVariants;
        el('variantLabelGroup').hidden = !hasVariants;
        document.querySelectorAll('.variant-stock').forEach((input) => { input.hidden = !track; });
    }

    function renderPhotos() {
        const box = el('productPhotos');
        box.replaceChildren();
        state.photos.forEach((url, index) => {
            box.append(h('figure', { class: `product-photo${index === 0 ? ' is-cover' : ''}` },
                h('img', { src: url, alt: `Product photo ${index + 1}` }),
                index === 0 ? h('figcaption', { text: 'Cover' }) : h('button', { type: 'button', class: 'photo-btn photo-cover', title: 'Make cover photo', 'aria-label': 'Make cover photo', text: '★', onclick: () => { state.photos.unshift(...state.photos.splice(index, 1)); renderPhotos(); } }),
                h('button', { type: 'button', class: 'photo-btn photo-remove', title: 'Remove photo', 'aria-label': 'Remove photo', text: '✕', onclick: () => { state.photos.splice(index, 1); renderPhotos(); } })));
        });
        el('productPhotoInput').closest('.photo-upload').hidden = state.photos.length >= 8;
    }

    function resizeImage(file, max = 1600) {
        return new Promise((resolve, reject) => {
            const image = new Image();
            const url = URL.createObjectURL(file);
            image.onload = () => {
                URL.revokeObjectURL(url);
                const scale = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight));
                const canvas = document.createElement('canvas');
                canvas.width = Math.round(image.naturalWidth * scale);
                canvas.height = Math.round(image.naturalHeight * scale);
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
                canvas.toBlob((blob) => (blob ? resolve({ blob, width: canvas.width, height: canvas.height }) : reject(new Error('Could not read that photo.'))), 'image/jpeg', 0.86);
            };
            image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file isn’t a photo we can read. Try a JPG or PNG.')); };
            image.src = url;
        });
    }

    function uploadMedia(blob, filename, meta) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', `/api/v1/tenants/${encodeURIComponent(getTenantSlug())}/media`);
            xhr.setRequestHeader('Authorization', `Bearer ${getToken()}`);
            xhr.setRequestHeader('X-Tenant-Slug', getTenantSlug());
            xhr.setRequestHeader('Content-Type', blob.type);
            xhr.setRequestHeader('X-File-Name', encodeURIComponent(filename));
            xhr.setRequestHeader('X-Media-Width', String(meta.width));
            xhr.setRequestHeader('X-Media-Height', String(meta.height));
            xhr.onload = () => {
                let data = {};
                try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
                if (xhr.status >= 200 && xhr.status < 300 && data.media?.url) resolve(data.media.url);
                else reject(new Error(data.error || (xhr.status === 403 ? 'Only the business owner can upload photos.' : `Upload failed (${xhr.status}).`)));
            };
            xhr.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
            xhr.send(blob);
        });
    }

    async function addPhotos(files) {
        const room = 8 - state.photos.length;
        const chosen = [...files].slice(0, room);
        if (!chosen.length) return;
        const status = el('photoStatus');
        el('saveProductBtn').disabled = true;
        try {
            for (let i = 0; i < chosen.length; i += 1) {
                status.textContent = `Uploading photo ${i + 1} of ${chosen.length}…`;
                const resized = await resizeImage(chosen[i]);
                const url = await uploadMedia(resized.blob, `${chosen[i].name.replace(/\.[^.]+$/, '') || 'product'}.jpg`, resized);
                state.photos.push(url);
                renderPhotos();
            }
            status.textContent = files.length > room ? `Added ${chosen.length}. A product can have up to 8 photos.` : 'Photos added. Save the product to keep them.';
        } catch (err) {
            status.textContent = err.message;
        } finally {
            el('saveProductBtn').disabled = false;
            el('productPhotoInput').value = '';
        }
    }

    function renderVariants() {
        const box = el('variantRows');
        box.replaceChildren();
        state.variants.forEach((variant, index) => {
            const label = h('input', { value: variant.label || '', maxlength: '60', placeholder: 'e.g. 22 inch', 'aria-label': 'Option' });
            const price = h('input', { type: 'number', min: '0', step: '50', value: variant.price ?? '', placeholder: 'Same price', 'aria-label': 'Price for this option' });
            const stock = h('input', { type: 'number', min: '0', step: '1', value: variant.stock ?? 0, class: 'variant-stock', 'aria-label': 'Stock for this option' });
            label.addEventListener('input', () => { variant.label = label.value; });
            price.addEventListener('input', () => { variant.price = price.value; });
            stock.addEventListener('input', () => { variant.stock = stock.value; });
            box.append(h('div', { class: 'variant-row' },
                h('label', {}, h('small', { text: 'Option' }), label),
                h('label', {}, h('small', { text: 'Price' }), price),
                h('label', { class: 'variant-stock' }, h('small', { text: 'In stock' }), stock),
                h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove option', text: '✕', onclick: () => { state.variants.splice(index, 1); renderVariants(); syncStockFields(); } })));
        });
        syncStockFields();
    }

    async function saveProduct(event) {
        event.preventDefault();
        if (state.saving) return;
        const error = el('productError');
        error.hidden = true;
        const body = {
            name: el('p_name').value,
            category: el('p_category').value,
            description: el('p_description').value,
            price: el('p_price').value,
            compare_at_price: el('p_compare').value,
            track_inventory: el('p_track').checked,
            stock_quantity: el('p_stock').value,
            low_stock_threshold: el('p_low').value,
            max_per_order: el('p_max').value,
            sku: el('p_sku').value,
            active: el('p_active').checked,
            featured: el('p_featured').checked,
            pickup_only: el('p_pickupOnly').checked,
            variant_label: el('p_variantLabel').value,
            variants: state.variants.filter((v) => String(v.label || '').trim()),
            images: state.photos
        };
        if (!body.name.trim()) { error.textContent = 'Give the product a name.'; error.hidden = false; return; }
        if (body.price === '' || Number(body.price) < 0) { error.textContent = 'Enter a price (0 for free items).'; error.hidden = false; return; }
        state.saving = true;
        el('saveProductBtn').disabled = true;
        try {
            if (state.editing) await apiFetch(`${API}/products/${state.editing.id}`, { method: 'PATCH', body });
            else await apiFetch(`${API}/products`, { method: 'POST', body });
            closeModal('productModal');
            showToast(state.editing ? 'Product saved.' : `${body.name.trim()} added to your shop.`, 'success');
            await loadProducts();
            loadSummary();
            if (!state.settings?.enabled && state.products.length === 1) showToast('Next: choose delivery & payments, then switch your shop on.', 'info');
        } catch (err) {
            error.textContent = err.message; error.hidden = false;
        } finally { state.saving = false; el('saveProductBtn').disabled = false; }
    }

    async function deleteProduct() {
        const product = state.editing;
        if (!product) return;
        if (!confirm(`Delete “${product.name}”? ${product.sold ? 'It has past orders, so it will be archived and kept on those orders.' : 'This can’t be undone.'}`)) return;
        try {
            const data = await apiFetch(`${API}/products/${product.id}`, { method: 'DELETE' });
            closeModal('productModal');
            showToast(data.archived ? 'Product archived (kept on past orders).' : 'Product deleted.', 'success');
            loadProducts();
            loadSummary();
        } catch (err) { showToast(err.message, 'error'); }
    }

    // ── Settings ────────────────────────────────────────────────────────────
    async function loadSettings() {
        const data = await apiFetch(`${API}/settings`);
        state.meta = data;
        state.settings = data.settings;
        el('viewShopLink').href = data.shopUrl;
        fillSettings();
    }

    function fillSettings() {
        const s = state.settings;
        el('set_enabled').checked = s.enabled;
        el('set_title').value = s.title;
        el('set_currency').value = s.currency;
        el('set_intro').value = s.intro || '';
        el('set_showOnHome').checked = s.showOnHome !== false;
        el('set_freeOver').value = s.freeDeliveryOver || 0;
        el('set_minOrder').value = s.minOrder || 0;
        el('set_pickupAddress').value = s.pickup?.address || '';
        el('set_pickupHours').value = s.pickup?.hours || '';
        el('set_pickupInstructions').value = s.pickup?.instructions || '';
        el('set_hold').value = s.holdUnpaidHours ?? 48;
        el('set_lowStock').checked = s.lowStockAlert !== false;
        el('set_orderEmail').value = s.orderEmail || '';
        el('set_returns').value = s.policies?.returns || '';
        renderDelivery();
        renderPayments();
        syncPower();
    }

    function syncPower() {
        const on = el('set_enabled').checked;
        el('shopPowerText').textContent = on
            ? 'On — a Shop page and cart appear on your website.'
            : 'Off — your website looks exactly the same as before.';
        el('shopOffBanner').hidden = Boolean(state.settings?.enabled);
        el('viewShopLink').hidden = !state.settings?.enabled;
    }

    function renderDelivery() {
        const list = el('deliveryList');
        list.replaceChildren();
        state.settings.deliveryOptions.forEach((option, index) => {
            const enabled = h('input', { type: 'checkbox', checked: option.enabled, 'aria-label': `Offer ${option.label}` });
            const fee = h('input', { type: 'number', min: '0', step: '50', value: option.fee, 'aria-label': `${option.label} price` });
            const eta = h('input', { maxlength: '60', value: option.eta || '', placeholder: 'e.g. 1–2 working days', 'aria-label': `${option.label} delivery time` });
            const freeOver = h('input', { type: 'number', min: '0', step: '500', value: option.freeOver || 0, 'aria-label': `${option.label} free over` });
            const description = h('input', { maxlength: '240', value: option.description || '', placeholder: 'What the customer should know', 'aria-label': `${option.label} description` });
            const label = h('input', { maxlength: '60', value: option.label, 'aria-label': 'Name' });
            const kind = h('select', { 'aria-label': 'What the customer fills in' },
                h('option', { value: 'address', text: 'Delivered to an address' }),
                h('option', { value: 'station', text: 'Collected at a depot / bus park' }),
                h('option', { value: 'pickup', text: 'Picked up from me' }));
            kind.value = option.kind;
            const sync = () => {
                option.enabled = enabled.checked;
                option.fee = fee.value;
                option.eta = eta.value;
                option.freeOver = freeOver.value;
                option.description = description.value;
                if (option.custom) { option.label = label.value; option.kind = kind.value; }
                row.classList.toggle('is-on', enabled.checked);
            };
            const row = h('div', { class: `delivery-row${option.enabled ? ' is-on' : ''}` },
                h('label', { class: 'delivery-row-head' },
                    h('span', { class: 'mini-switch' }, enabled, h('span', { class: 'mini-switch-ui', 'aria-hidden': 'true' })),
                    h('span', { class: 'delivery-row-icon', 'aria-hidden': 'true', text: DELIVERY_ICON[option.kind] || '📦' }),
                    h('span', { class: 'delivery-row-title' },
                        h('strong', { text: option.label }),
                        option.custom ? h('small', { text: 'Your own delivery option' }) : h('small', { text: option.international ? 'Overseas — customer enters country & postcode' : option.kind === 'pickup' ? 'Customer collects from your location' : option.kind === 'station' ? 'Customer collects at a depot or bus park' : 'Delivered to the customer’s address' })),
                    h('span', { class: 'delivery-row-fee', text: option.enabled ? (Number(option.fee) ? money(option.fee) : 'Free') : 'Off' })),
                h('div', { class: 'delivery-row-fields' },
                    option.custom ? h('div', { class: 'form-group' }, h('label', { text: 'Name' }), label) : null,
                    option.custom ? h('div', { class: 'form-group' }, h('label', { text: 'Type' }), kind) : null,
                    h('div', { class: 'form-group' }, h('label', { text: 'Price' }), fee),
                    h('div', { class: 'form-group' }, h('label', { text: 'How long it takes' }), eta),
                    option.kind !== 'pickup' ? h('div', { class: 'form-group' }, h('label', { text: 'Free when order is over (0 = never)' }), freeOver) : null,
                    h('div', { class: 'form-group delivery-row-wide' }, h('label', { text: 'Note for customers' }), description),
                    option.custom ? h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Remove this option', onclick: () => { state.settings.deliveryOptions.splice(index, 1); renderDelivery(); } }) : null));
            [enabled, fee, eta, freeOver, description, label, kind].forEach((input) => input.addEventListener('input', () => {
                sync();
                row.querySelector('.delivery-row-fee').textContent = option.enabled ? (Number(option.fee) ? money(option.fee) : 'Free') : 'Off';
            }));
            enabled.addEventListener('change', sync);
            kind.addEventListener('change', sync);
            list.append(row);
        });
    }

    function renderPayments() {
        const list = el('paymentList');
        list.replaceChildren();
        const chosen = new Set(state.settings.paymentMethods);
        const gateways = state.meta.gateways.filter((g) => !['paypal', 'manual'].includes(g.key) || g.connected);
        const items = [
            ...gateways.map((g) => ({ key: g.key, label: g.key === 'manual' ? 'Bank transfer' : g.label, connected: g.connected, hint: g.kind === 'link' ? 'Customer pays online through your link' : 'Customer pays, then uploads a screenshot for you to check' })),
            ...state.meta.offlineMethods.map((m) => ({ key: m.key, label: m.label, connected: true, hint: m.key === 'cash_on_pickup' ? 'Only offered for pickup orders' : 'Only offered for delivery orders — collect cash on arrival' }))
        ];
        items.forEach((item) => {
            const input = h('input', { type: 'checkbox', checked: chosen.has(item.key) && item.connected, disabled: !item.connected });
            input.addEventListener('change', () => {
                const set = new Set(state.settings.paymentMethods);
                if (input.checked) set.add(item.key); else set.delete(item.key);
                state.settings.paymentMethods = [...set];
            });
            list.append(h('label', { class: `payment-option${item.connected ? '' : ' is-disabled'}` },
                input,
                h('span', {}, h('strong', { text: item.label }), h('small', { text: item.connected ? item.hint : 'Not connected yet — set it up in Settings → Payment gateways' }))));
        });
    }

    function collectSettings() {
        return {
            ...state.settings,
            enabled: el('set_enabled').checked,
            title: el('set_title').value,
            currency: el('set_currency').value,
            intro: el('set_intro').value,
            showOnHome: el('set_showOnHome').checked,
            freeDeliveryOver: el('set_freeOver').value,
            minOrder: el('set_minOrder').value,
            pickup: { address: el('set_pickupAddress').value, hours: el('set_pickupHours').value, instructions: el('set_pickupInstructions').value },
            holdUnpaidHours: el('set_hold').value,
            lowStockAlert: el('set_lowStock').checked,
            orderEmail: el('set_orderEmail').value,
            policies: { ...(state.settings.policies || {}), returns: el('set_returns').value }
        };
    }

    async function saveSettings(event) {
        event.preventDefault();
        if (state.saving) return;
        const next = collectSettings();
        const status = el('settingsStatus');
        if (next.enabled && !state.products.some((p) => p.active)) {
            status.textContent = 'Add at least one product before switching your shop on.';
            showTab('settings', { push: false });
            return;
        }
        if (next.enabled && !next.paymentMethods.length) {
            if (!confirm('You haven’t picked any payment methods, so customers can’t check out. Switch the shop on anyway?')) return;
        }
        state.saving = true;
        el('saveSettingsBtn').disabled = true;
        status.textContent = 'Saving…';
        const wasOn = state.settings.enabled;
        try {
            const data = await apiFetch(`${API}/settings`, { method: 'PUT', body: { settings: next } });
            state.settings = data.settings;
            fillSettings();
            status.textContent = 'Saved.';
            showToast(!wasOn && data.settings.enabled ? '🎉 Your shop is live on your website!' : wasOn && !data.settings.enabled ? 'Shop switched off. Your website is back to normal.' : 'Shop settings saved.', 'success');
            loadOrders();
        } catch (err) {
            status.textContent = err.message;
            showToast(err.message, 'error');
        } finally { state.saving = false; el('saveSettingsBtn').disabled = false; }
    }

    function addCustomDelivery() {
        const name = prompt('Name of the delivery option (e.g. “Weekend drop-off in Portmore”)');
        if (!name || !name.trim()) return;
        state.settings.deliveryOptions.push({ key: '', label: name.trim().slice(0, 60), kind: 'address', enabled: true, fee: 0, eta: '', description: '', freeOver: 0, custom: true });
        renderDelivery();
        el('deliveryList').lastElementChild?.querySelector('input[type=number]')?.focus();
    }

    // ── Record a sale (walk-in / phone / WhatsApp) ─────────────────────────
    function saleLine() {
        const product = h('select', { 'aria-label': 'Product', required: true },
            h('option', { value: '', text: 'Choose a product…' }),
            ...state.products.filter((p) => p.active).map((p) => h('option', { value: p.id, text: `${p.name} — ${money(p.price)}${p.total_stock === 0 ? ' (sold out)' : ''}`, disabled: p.total_stock === 0 && !p.variants?.length })));
        const variant = h('select', { 'aria-label': 'Option', hidden: true });
        const qty = h('input', { type: 'number', min: '1', value: '1', 'aria-label': 'Quantity' });
        product.addEventListener('change', () => {
            const p = state.products.find((x) => x.id === product.value);
            variant.replaceChildren();
            variant.hidden = !p?.variants?.length;
            (p?.variants || []).forEach((v) => variant.append(h('option', { value: v.id, text: `${v.label}${v.price != null ? ` — ${money(v.price)}` : ''}${p.track_inventory ? ` (${v.stock} left)` : ''}`, disabled: p.track_inventory && Number(v.stock) <= 0 })));
        });
        const row = h('div', { class: 'sale-line' }, product, variant, qty,
            h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove line', text: '✕', onclick: () => { if (el('saleLines').children.length > 1) row.remove(); } }));
        return row;
    }

    function openSale() {
        if (!state.products.some((p) => p.active)) { showToast('Add a product first.', 'error'); showTab('products'); return; }
        el('saleForm').reset();
        el('saleLines').replaceChildren(saleLine());
        el('saleError').hidden = true;
        const delivery = el('sale_delivery');
        delivery.replaceChildren(...state.settings.deliveryOptions.filter((d) => d.enabled || d.kind === 'pickup').map((d) => h('option', { value: d.key, text: `${d.label}${Number(d.fee) ? ` — ${money(d.fee)}` : ''}` })));
        el('sale_parish').replaceChildren(h('option', { value: '', text: 'Choose parish' }), ...state.meta.parishes.map((p) => h('option', { value: p, text: p })));
        syncSaleDelivery();
        openModal('saleModal');
    }

    function syncSaleDelivery() {
        const option = state.settings.deliveryOptions.find((d) => d.key === el('sale_delivery').value);
        el('saleAddress').hidden = !option || option.kind === 'pickup';
        el('sale_line1').previousElementSibling.textContent = option?.kind === 'station' ? (option.stationLabel || 'Collection point') : 'Street address';
        el('sale_town').closest('.form-group').hidden = option?.kind === 'station';
    }

    async function saveSale(event) {
        event.preventDefault();
        const error = el('saleError');
        error.hidden = true;
        const items = [...el('saleLines').children].map((row) => {
            const [product, variant, qty] = row.querySelectorAll('select, input');
            return { product_id: product.value, variant_id: variant.hidden ? undefined : variant.value, quantity: Number(qty.value) || 1 };
        }).filter((i) => i.product_id);
        if (!items.length) { error.textContent = 'Choose at least one product.'; error.hidden = false; return; }
        const option = state.settings.deliveryOptions.find((d) => d.key === el('sale_delivery').value);
        const body = {
            items,
            customer: { name: el('sale_name').value, phone: el('sale_phone').value, email: el('sale_email').value },
            delivery_key: el('sale_delivery').value,
            address: option?.kind === 'station' ? { station: el('sale_line1').value, parish: el('sale_parish').value } : { line1: el('sale_line1').value, town: el('sale_town').value, parish: el('sale_parish').value },
            payment_method: el('sale_payment').value
        };
        el('saveSaleBtn').disabled = true;
        try {
            const data = await apiFetch(`${API}/orders`, { method: 'POST', body });
            closeModal('saleModal');
            showToast(`Sale recorded as order #${data.order.order_number}.`, 'success');
            refreshAfterChange();
        } catch (err) { error.textContent = err.message; error.hidden = false; }
        finally { el('saveSaleBtn').disabled = false; }
    }

    // ── Wire up ─────────────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', async () => {
        if (!requireAuth()) return;
        populateUserUI();
        const user = getUser();
        if (!['tenant_admin', 'staff'].includes(user?.role)) { location.href = 'index.html'; return; }

        document.querySelectorAll('[data-close-modal]').forEach((button) => button.addEventListener('click', () => closeModal(button.dataset.closeModal)));
        document.querySelectorAll('.modal-overlay').forEach((overlay) => overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(overlay.id); }));
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            const open = [...document.querySelectorAll('.modal-overlay.open[id]')].pop();
            if (open) closeModal(open.id);
        });
        document.querySelectorAll('.shop-tab').forEach((tab) => tab.addEventListener('click', () => showTab(tab.dataset.tab)));
        document.querySelectorAll('.shop-stat[data-filter]').forEach((stat) => stat.addEventListener('click', () => setOrderFilter(stat.dataset.filter)));
        el('orderFilters').addEventListener('click', (e) => { const chip = e.target.closest('.shop-chip'); if (chip) setOrderFilter(chip.dataset.status); });
        let searchTimer;
        el('orderSearch').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { state.orderQuery = el('orderSearch').value.trim(); state.orderOffset = 0; loadOrders(); }, 300); });
        el('ordersPrev').addEventListener('click', () => { state.orderOffset = Math.max(0, state.orderOffset - state.pageSize); loadOrders(); });
        el('ordersNext').addEventListener('click', () => { state.orderOffset += state.pageSize; loadOrders(); });
        el('exportOrdersBtn').addEventListener('click', async () => { try { await download(`/orders/export.csv?status=${encodeURIComponent(state.orderStatus === 'open' ? 'all' : state.orderStatus)}`, `orders-${new Date().toISOString().slice(0, 10)}.csv`); } catch (err) { showToast(err.message, 'error'); } });
        el('recordSaleBtn').addEventListener('click', openSale);
        el('addSaleLineBtn').addEventListener('click', () => el('saleLines').append(saleLine()));
        el('sale_delivery').addEventListener('change', syncSaleDelivery);
        el('saleForm').addEventListener('submit', saveSale);
        el('addProductBtn').addEventListener('click', () => openProduct(null));
        el('productSearch').addEventListener('input', renderProducts);
        el('productForm').addEventListener('submit', saveProduct);
        el('deleteProductBtn').addEventListener('click', deleteProduct);
        el('productPhotoInput').addEventListener('change', (e) => addPhotos(e.target.files));
        el('p_track').addEventListener('change', syncStockFields);
        el('addVariantBtn').addEventListener('click', () => { state.variants.push({ label: '', price: '', stock: 0 }); renderVariants(); el('variantRows').lastElementChild?.querySelector('input')?.focus(); });
        el('shopSettingsForm').addEventListener('submit', saveSettings);
        el('set_enabled').addEventListener('change', () => { el('shopPowerText').textContent = el('set_enabled').checked ? 'Will switch on when you save.' : 'Will switch off when you save — your website goes back to normal.'; });
        el('addDeliveryBtn').addEventListener('click', addCustomDelivery);
        el('setupShopBtn').addEventListener('click', () => { showTab(state.products.length ? 'settings' : 'products'); if (!state.products.length) openProduct(null); });

        if (!isOwner()) {
            el('shopSettingsForm').querySelectorAll('input, select, textarea, button').forEach((input) => { input.disabled = true; });
            el('settingsStatus').textContent = 'Only the business owner can change shop settings.';
        }

        try { await loadSettings(); } catch (err) { showToast(err.message, 'error'); }
        await Promise.all([loadProducts(), loadSummary(), loadOrders()]);

        const params = new URLSearchParams(location.search);
        const tab = params.get('tab');
        if (['orders', 'products', 'settings'].includes(tab)) showTab(tab, { push: false });
        else if (!state.settings?.enabled && !state.summary?.open && !state.products.length) showTab('products', { push: false });
        const productId = params.get('product');
        if (productId) { const p = state.products.find((x) => x.id === productId); if (p) { showTab('products', { push: false }); openProduct(p); } }
        const orderId = params.get('order');
        if (orderId) openOrder(orderId);
    });

    function setOrderFilter(status) {
        state.orderStatus = status;
        state.orderOffset = 0;
        document.querySelectorAll('#orderFilters .shop-chip').forEach((chip) => chip.classList.toggle('active', chip.dataset.status === status));
        showTab('orders');
        loadOrders();
    }
}());
