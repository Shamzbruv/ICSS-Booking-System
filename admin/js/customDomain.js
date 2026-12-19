/* ICSS Admin — Custom domain: choose an address, pay with PayPal, add DNS records, go live.
   No inline handlers (CSP). Prices and plans come from the server; this page never sends them. */
(function () {
    'use strict';

    const API = '/api/v1/custom-domain';
    const el = (id) => document.getElementById(id);
    const state = { data: null, checked: null, polling: null, busy: false };

    function h(tag, attrs = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs || {})) {
            if (value === null || value === undefined || value === false) continue;
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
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
    const usd = (n) => `US$${Number(n || 0).toFixed(2)}`;
    const jmd = (n) => `J$${Number(n || 0).toLocaleString('en-US')}`;
    function date(value) {
        if (!value) return '—';
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-JM', { day: 'numeric', month: 'long', year: 'numeric' });
    }
    function ago(value) {
        if (!value) return '';
        const mins = Math.round((Date.now() - new Date(value).getTime()) / 60000);
        if (mins < 1) return 'just now';
        if (mins < 60) return `${mins} min ago`;
        return `${Math.round(mins / 60)} h ago`;
    }
    function toast(message, type) { if (typeof showToast === 'function') showToast(message, type); }
    function banner(message, tone = 'info') {
        const node = el('cdBanner');
        node.textContent = message || '';
        node.dataset.tone = tone;
        node.hidden = !message;
    }
    async function call(path, options) {
        if (state.busy) return null;
        state.busy = true;
        try { return await apiFetch(API + path, options); }
        finally { state.busy = false; }
    }
    function show(id, visible) { el(id).hidden = !visible; }
    async function copy(text) {
        try { await navigator.clipboard.writeText(text); toast('Copied'); }
        catch { window.prompt('Copy this:', text); }
    }

    // ── Rendering ─────────────────────────────────────────────────────────────
    const ADDON_LABELS = {
        pending_approval: 'Waiting for you to approve in PayPal', pending_payment: 'Waiting for PayPal to confirm the first payment',
        active: 'Active', past_due: 'Payment failed — update PayPal', cancelled: 'Cancelled (works until paid period ends)',
        expired: 'Ended', refunded: 'Refunded', complimentary: 'Provided by ICSS',
    };
    const DOMAIN_STEPS = {
        pending_dns: ['Waiting for your DNS records', 'Add the records in step 3. We check automatically every few minutes.'],
        verifying: ['Records found — getting your security certificate', 'This usually takes 5–30 minutes. You can leave this page.'],
        error: ['Something needs fixing', ''],
        disabled: ['Paused', ''],
        active: ['Live', ''],
    };

    function render() {
        const d = state.data;
        el('cdLoading').hidden = true;
        if (!d.enabled) {
            show('cdOff', true); show('cdMain', false);
            el('cdOffIcssLink').textContent = d.icssUrl; el('cdOffIcssLink').href = d.icssUrl;
            return;
        }
        show('cdOff', false); show('cdMain', true);
        el('cdIcssLink').textContent = d.icssUrl; el('cdIcssLink').href = d.icssUrl;
        document.querySelectorAll('.cd-icss-url').forEach((n) => { n.textContent = d.icssUrl; });
        el('cdBasePrice').textContent = `${jmd(d.pricing.baseJmd)}/mo`;
        el('cdAddonPrice').textContent = `+ ${usd(d.pricing.addonUsd)}/mo`;
        el('cdAddonJmd').textContent = `about ${jmd(d.pricing.addonJmd)}`;
        el('cdTotalPrice').textContent = `${jmd(d.pricing.totalJmd)}/mo`;
        el('cdDisclosure').textContent = d.pricing.disclosure;
        el('cdAcceptAmount').textContent = usd(d.pricing.addonUsd);
        const bundled = d.includedInProfessional === true;
        el('cdBaseLabel').textContent = bundled ? 'Professional subscription' : 'ICSS Bookings plan';
        el('cdAddonLabel').textContent = bundled ? 'Custom domain' : 'Custom domain add-on';
        el('cdPriceNote').textContent = bundled ? 'Connection of one domain you own included in your Professional subscription. Domain purchase and renewal are not included.' : 'Connection of one domain you own. Billed by PayPal separately from your plan, with its own monthly date. Domain purchase and renewal are not included.';
        el('cdPaymentStepLabel').textContent = bundled ? 'Included in Professional' : 'Pay with PayPal';
        if (bundled) {
            el('cdBasePrice').textContent = 'US$56.66/mo';
            el('cdAddonPrice').textContent = 'Included';
            el('cdAddonJmd').textContent = 'No additional payment';
            el('cdDisclosure').textContent = 'Your Professional subscription includes connecting a domain you own. ICSS does not supply domains; buy and renew yours directly with your registrar.';
        }

        const addon = d.addon;
        const domain = d.domain;
        const paidOrPending = addon && ['pending_payment', 'active', 'past_due', 'cancelled', 'complimentary'].includes(addon.status);
        let step = 1;
        if (domain) step = domain.status === 'active' ? 5 : (domain.dnsStatus === 'ok' ? 4 : 3);
        else if (d.entitled) step = 1;
        else if (state.checked || (addon && addon.status === 'pending_payment')) step = 2;

        if (!d.baseActive) banner('Your ICSS Bookings subscription needs to be active to use a custom domain.', 'warn');
        else if (addon?.status === 'past_due') banner(`PayPal couldn't collect the custom domain payment. Update your payment method in PayPal before ${date(addon.graceUntil)} to keep your domain connected.`, 'warn');
        else if (domain?.status === 'disabled') banner(domain.lastError || 'Your custom domain is paused.', 'warn');

        document.querySelectorAll('#cdSteps li').forEach((li) => {
            const n = Number(li.dataset.step);
            li.classList.toggle('done', n < step || (n === 2 && d.entitled));
            li.classList.toggle('current', n === Math.min(step, 4));
        });
        document.querySelectorAll('.cd-domain-name').forEach((n) => { n.textContent = domain?.hostname || state.checked?.displayHostname || 'your domain'; });

        show('cdStepChoose', !domain && (step === 1 || !state.checked) && !(addon?.status === 'pending_payment'));
        renderPay(step === 2 && !d.entitled);
        show('cdStepDns', Boolean(domain && domain.status !== 'active'));
        if (domain && domain.status !== 'active') renderRecords(domain);
        show('cdStepVerify', Boolean(domain && domain.status !== 'active'));
        if (domain && domain.status !== 'active') renderStatus(domain);
        show('cdLive', Boolean(domain && domain.status === 'active'));
        if (domain?.status === 'active') {
            el('cdLiveHost').textContent = domain.hostname;
            el('cdVisitLink').href = domain.siteUrl;
        }
        if (!d.available?.checkout && !d.entitled && !addon) banner('Custom domain checkout is being set up. Please check back soon.', 'info');
        renderBilling(addon, domain, paidOrPending);
        managePolling(domain, addon);
    }

    function renderPay(visible) {
        show('cdStepPay', visible);
        if (!visible) return;
        const d = state.data;
        const host = state.checked?.displayHostname;
        const summary = el('cdPaySummary');
        summary.replaceChildren(
            host ? h('p', {}, 'Address: ', h('strong', { text: host })) : null,
            h('p', {}, `Charged today and every month by PayPal: `, h('strong', { text: `${usd(d.pricing.addonUsd)} (USD)` })),
        );
        const waiting = d.addon?.status === 'pending_payment';
        show('cdPaymentWaiting', waiting);
        el('cdPayBtn').hidden = waiting;
        el('cdAcceptTerms').closest('label').hidden = waiting;
        el('cdPayBtn').disabled = !el('cdAcceptTerms').checked || !d.available?.checkout;
    }

    function renderRecords(domain) {
        const wrap = el('cdRecords');
        const purposes = { route: 'Points your address to ICSS', ownership: 'Proves you own the domain', certificate: 'Lets us issue your security certificate' };
        wrap.replaceChildren(...domain.records.map((record) => h('div', { class: `cd-record${record.ok ? ' ok' : ''}` },
            h('div', { class: 'cd-record-purpose' }, record.ok ? '✓ ' : '', purposes[record.purpose] || ''),
            h('div', { class: 'cd-record-grid' },
                field('Type', record.type),
                field('Host / Name', record.host || record.name, `Some companies want the full name: ${record.name}`),
                field(record.type === 'CNAME' ? 'Value / Points to' : 'Value', record.value),
                field('TTL', 'Automatic (or 5 min)', null, false)))));
        if (!domain.records.length) wrap.replaceChildren(h('p', { class: 'cd-small' }, 'No records needed right now.'));
        renderGuide(currentGuide());
    }

    function field(label, value, hint = null, copyable = true) {
        return h('div', { class: 'cd-field' },
            h('span', { class: 'cd-field-label', text: label }),
            h('code', { text: value }),
            copyable ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', 'aria-label': `Copy ${label}`, onclick: () => copy(value) }, 'Copy') : null,
            hint ? h('span', { class: 'cd-small cd-hint', text: hint }) : null);
    }

    const GUIDES = {
        namecheap: ['Sign in to Namecheap and open Domain List.', 'Click Manage next to your domain, then the Advanced DNS tab.', 'Under Host Records click Add New Record. Choose the Type shown above (CNAME Record or TXT Record).', 'In Host enter only the Host value above (Namecheap adds your domain for you). In Value paste the Value above. TTL: Automatic.', 'If the same Host already has an A, CNAME or URL Redirect record, delete that one record. Click Save All Changes.', 'If you don\'t see Host Records, your DNS is managed elsewhere (for example your web host). Add the records there.'],
        godaddy: ['Sign in to GoDaddy and open your Domain Portfolio.', 'Select your domain, then DNS.', 'Select Add New Record and choose the Type shown above.', 'Name: enter only the Host value above. Value: paste the Value above. TTL: leave the default.', 'If the same Name already has a record, edit that record instead of adding a second one. Select Save.'],
        cloudflare: ['Sign in to Cloudflare and select your domain.', 'Go to DNS → Records and select Add record.', 'Choose the Type shown above. Name: the Host value above. Target / Content: the Value above.', 'For the CNAME record set Proxy status to DNS only (grey cloud). An orange cloud stops it working.', 'Select Save.'],
        other: ['Sign in where your domain\'s DNS is managed (often where you bought it).', 'Find "DNS", "DNS records", "Zone editor" or "Host records".', 'Add each record above with the same Type, Host/Name and Value.', 'If your provider asks for the full name, use the full name shown under Host.', 'Save. Changes usually show within an hour, sometimes up to 24 hours.'],
    };
    function currentGuide() { return document.querySelector('#cdGuideTabs [aria-selected="true"]')?.dataset.guide || 'namecheap'; }
    function renderGuide(key) {
        document.querySelectorAll('#cdGuideTabs [role="tab"]').forEach((tab) => tab.setAttribute('aria-selected', String(tab.dataset.guide === key)));
        el('cdGuideBody').replaceChildren(h('ol', {}, GUIDES[key].map((line) => h('li', { text: line }))));
    }

    function renderStatus(domain) {
        const [title, body] = DOMAIN_STEPS[domain.status] || ['Checking', ''];
        el('cdStatus').replaceChildren(
            h('div', { class: `cd-status-pill tone-${domain.status}` }, title),
            h('p', { text: domain.lastError || body }),
            h('ul', { class: 'cd-checklist' },
                h('li', { class: domain.dnsStatus === 'ok' ? 'ok' : '' }, 'Address points to ICSS'),
                h('li', { class: domain.ownershipStatus === 'active' ? 'ok' : '' }, 'Ownership confirmed'),
                h('li', { class: domain.sslStatus === 'active' ? 'ok' : '' }, 'Security certificate (https) ready')));
        el('cdLastChecked').textContent = domain.lastCheckedAt ? `Last checked ${ago(domain.lastCheckedAt)}. We keep checking automatically.` : 'We\'ll check automatically.';
    }

    function renderBilling(addon, domain, paidOrPending) {
        const bundled = state.data.includedInProfessional === true;
        show('cdBilling', bundled || Boolean(addon));
        if (bundled && !addon) {
            el('cdBillingFacts').replaceChildren(h('dt', {text:'Plan'}), h('dd', {text:'Professional · US$56.66/month'}), h('dt', {text:'Custom domain'}), h('dd', {text:'Included'}));
            el('cdDisconnectBtn').hidden = !domain;
            el('cdCancelBtn').hidden = true;
            el('cdBillingNote').textContent = 'Disconnecting your domain does not change your Professional subscription. Manage your subscription directly in PayPal.';
            return;
        }
        if (!addon) return;
        const facts = [
            ['Status', ADDON_LABELS[addon.status] || addon.status],
            ['Amount', addon.amount ? `${usd(addon.amount)} per month (charged in USD by PayPal)` : '—'],
        ];
        if (addon.nextBillingAt) facts.push(['Next charge', date(addon.nextBillingAt)]);
        if (addon.paidThrough && ['cancelled', 'active', 'past_due'].includes(addon.status)) facts.push([addon.status === 'cancelled' ? 'Works until' : 'Paid through', date(addon.paidThrough)]);
        if (addon.lastPaymentAt) facts.push(['Last payment', `${usd(addon.lastPaymentAmount)} on ${date(addon.lastPaymentAt)}`]);
        if (addon.compUntil && addon.status === 'complimentary') facts.push(['Provided until', date(addon.compUntil)]);
        el('cdBillingFacts').replaceChildren(...facts.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
        el('cdDisconnectBtn').hidden = !domain;
        el('cdCancelBtn').hidden = !paidOrPending || ['cancelled', 'complimentary'].includes(addon.status);
        if (addon.paidThrough) el('cdCancelImpact').textContent = `PayPal will stop charging for the custom domain. Your domain keeps working until ${date(addon.paidThrough)}, then visitors will need your ICSS link (${state.data.icssUrl}). Your ICSS Bookings plan isn't affected.`;
    }

    function managePolling(domain, addon) {
        const waiting = (domain && ['pending_dns', 'verifying'].includes(domain.status)) || addon?.status === 'pending_payment';
        if (waiting && !state.polling) state.polling = setInterval(() => load({ quiet: true }), 30000);
        if (!waiting && state.polling) { clearInterval(state.polling); state.polling = null; }
    }

    // ── Actions ───────────────────────────────────────────────────────────────
    async function load({ quiet = false } = {}) {
        try {
            state.data = await apiFetch(API);
            render();
        } catch (err) {
            if (quiet) return;
            el('cdLoading').textContent = err.message || 'Could not load custom domain settings.';
        }
    }

    function chosenPrefix() { return document.querySelector('input[name="cdUse"]:checked')?.value || 'www'; }

    async function checkAddress(event) {
        event.preventDefault();
        let value = el('cdHostname').value.trim();
        if (!value) { el('cdHostname').focus(); return; }
        const result = el('cdCheckResult');
        result.hidden = false;
        result.className = 'cd-result';
        result.textContent = 'Checking…';
        try {
            const data = await call('/check', { method: 'POST', body: { hostname: value } });
            if (!data) return;
            state.checked = data;
            const tips = [];
            if (data.warning) tips.push(h('p', { class: 'cd-warn', text: data.warning }));
            if (chosenPrefix() === 'book' && data.subdomain === 'www') tips.push(h('p', { class: 'cd-warn', text: `You chose to keep your current website, but ${data.displayHostname} is usually your main website address. Consider book.${data.registrableDomain} instead.` }));
            result.classList.add('ok');
            result.replaceChildren(h('p', {}, '✓ ', h('strong', { text: data.displayHostname }), ' can be used.'), ...tips,
                state.data.entitled
                    ? h('button', { type: 'button', class: 'btn btn-primary', onclick: connect }, `Connect ${data.displayHostname}`)
                    : h('button', { type: 'button', class: 'btn btn-primary', onclick: () => { render(); el('cdStepPay').scrollIntoView({ behavior: 'smooth' }); } }, 'Continue'));
        } catch (err) {
            state.checked = null;
            result.classList.add('error');
            result.textContent = err.message;
        }
    }

    async function startCheckout() {
        if (!el('cdAcceptTerms').checked) return;
        el('cdPayBtn').disabled = true;
        try {
            const data = await call('/checkout', { method: 'POST', body: { accept_terms: true, hostname: state.checked?.hostname || null } });
            if (!data) return;
            if (data.state === 'approve' && data.approveUrl) {
                try { sessionStorage.setItem('icss.cd.hostname', state.checked?.hostname || ''); } catch { /* optional */ }
                window.location.href = data.approveUrl;
                return;
            }
            toast(data.state === 'already_active' ? 'Your add-on is already active.' : 'Waiting for PayPal to confirm your payment.');
            await load();
        } catch (err) {
            toast(err.message, 'error');
            el('cdPayBtn').disabled = false;
        }
    }

    async function confirmReturn(reference, subscriptionId) {
        try {
            const data = await apiFetch(`${API}/checkout/confirm`, { method: 'POST', body: { reference, subscription_id: subscriptionId } });
            state.data = data;
            if (data.entitled) {
                banner('Payment confirmed. Now connect your address.', 'ok');
                let saved = '';
                try { saved = sessionStorage.getItem('icss.cd.hostname') || ''; } catch { /* optional */ }
                if (saved && !data.domain) { el('cdHostname').value = saved; state.checked = null; }
                history.replaceState(null, '', location.pathname);
            } else {
                banner('PayPal has your approval. We\'re waiting for the first payment to go through — this page updates automatically.', 'info');
            }
        } catch (err) {
            banner(err.message, 'warn');
        }
    }

    async function connect() {
        const hostname = state.checked?.hostname || el('cdHostname').value.trim();
        try {
            const data = await call('/connect', { method: 'POST', body: { hostname } });
            if (!data) return;
            toast('Address added. Now add the DNS records.');
            await load();
            el('cdStepDns').scrollIntoView({ behavior: 'smooth' });
        } catch (err) { toast(err.message, 'error'); }
    }

    async function refresh() {
        el('cdRefreshBtn').disabled = true;
        try {
            const data = await call('/refresh', { method: 'POST' });
            if (data?.throttled) toast('We just checked. Try again in a few seconds.');
            await load();
        } catch (err) { toast(err.message, 'error'); }
        finally { el('cdRefreshBtn').disabled = false; }
    }

    function openModal(id) { el(id).classList.add('open'); }
    function closeModals() { document.querySelectorAll('.modal-overlay.open').forEach((m) => m.classList.remove('open')); }

    async function disconnect() {
        try { await call('/disconnect', { method: 'POST', body: { confirm: true } }); closeModals(); toast('Domain disconnected.'); await load(); }
        catch (err) { toast(err.message, 'error'); }
    }
    async function cancelAddon() {
        try {
            await call('/cancel', { method: 'POST', body: { confirm: true, reason: el('cdCancelReason').value } });
            closeModals(); toast('Add-on cancelled. PayPal will not charge you again for it.'); await load();
        } catch (err) { toast(err.message, 'error'); }
    }
    async function sendHelp() {
        const message = el('cdHelpMessage').value.trim();
        if (message.length < 5) { el('cdHelpMessage').focus(); return; }
        try { await call('/support', { method: 'POST', body: { message } }); closeModals(); el('cdHelpMessage').value = ''; toast('Sent. We\'ll get back to you by email.'); }
        catch (err) { toast(err.message, 'error'); }
    }

    // ── Wire up ───────────────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', async () => {
        if (typeof requireAuth === 'function' && !requireAuth()) return;
        if (typeof populateUserUI === 'function') populateUserUI();
        el('cdCheckForm').addEventListener('submit', checkAddress);
        document.querySelectorAll('input[name="cdUse"]').forEach((input) => input.addEventListener('change', () => {
            el('cdHostname').placeholder = input.value === 'book' ? 'book.yourbusiness.com' : 'www.yourbusiness.com';
        }));
        el('cdAcceptTerms').addEventListener('change', () => { el('cdPayBtn').disabled = !el('cdAcceptTerms').checked || !state.data?.available?.checkout; });
        el('cdPayBtn').addEventListener('click', startCheckout);
        el('cdChangeAddressBtn').addEventListener('click', () => { state.checked = null; render(); el('cdHostname').focus(); });
        el('cdRecheckPaymentBtn').addEventListener('click', async () => {
            const ref = new URLSearchParams(location.search).get('ref');
            if (ref) await confirmReturn(ref, null);
            await load();
        });
        el('cdRefreshBtn').addEventListener('click', refresh);
        el('cdHelpBtn').addEventListener('click', () => openModal('cdHelpModal'));
        el('cdLiveHelpBtn').addEventListener('click', () => openModal('cdHelpModal'));
        el('cdSendHelp').addEventListener('click', sendHelp);
        el('cdCopyLinkBtn').addEventListener('click', () => copy(state.data?.domain?.siteUrl || ''));
        el('cdDisconnectBtn').addEventListener('click', () => openModal('cdDisconnectModal'));
        el('cdConfirmDisconnect').addEventListener('click', disconnect);
        el('cdCancelBtn').addEventListener('click', () => openModal('cdCancelModal'));
        el('cdConfirmCancel').addEventListener('click', cancelAddon);
        document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModals));
        document.querySelectorAll('.modal-overlay').forEach((m) => m.addEventListener('click', (e) => { if (e.target === m) closeModals(); }));
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });
        document.querySelectorAll('#cdGuideTabs [role="tab"]').forEach((tab) => tab.addEventListener('click', () => renderGuide(tab.dataset.guide)));

        const params = new URLSearchParams(location.search);
        await load();
        if (params.get('paypal') === 'return' && params.get('ref')) {
            await confirmReturn(params.get('ref'), params.get('subscription_id'));
            render();
        } else if (params.get('paypal') === 'cancel') {
            banner('PayPal checkout was cancelled. Nothing was charged.', 'info');
            history.replaceState(null, '', location.pathname);
        }
    });
})();
