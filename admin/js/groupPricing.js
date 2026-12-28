/* Service form: currency and "price by number of people".
 * The server checks the same rules again (server/services/partyPricing.js); this file only helps
 * the business fill them in and shows what customers will pay. */
(function () {
    const SYMBOLS = { JMD: 'J$', USD: 'US$' };
    const MAX_TIERS = 10;
    const el = (id) => document.getElementById(id);

    function money(amount, currency) {
        const value = Math.round(Number(amount || 0) * 100) / 100;
        return (SYMBOLS[currency] || `${currency} `) + value.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 });
    }

    const singular = (unit) => (unit === 'people' ? 'person' : unit.endsWith('s') ? unit.slice(0, -1) : unit);

    function currency() { return el('svc_currency')?.value || 'JMD'; }

    function addRow(tier = {}) {
        const body = el('gp_rows');
        if (body.children.length >= MAX_TIERS) return;
        const last = readRows().slice(-1)[0];
        const from = tier.from ?? (last ? Number(last.to || last.from || 0) + 1 : 1);
        const tr = document.createElement('div');
        tr.className = 'gp-row';
        tr.innerHTML = `
            <label class="gp-cell gp-cell-from"><span>From</span><input type="number" class="form-control gp-from" min="1" max="500" step="1"></label>
            <label class="gp-cell gp-cell-to"><span>To</span><input type="number" class="form-control gp-to" min="1" max="500" step="1"></label>
            <label class="gp-cell gp-cell-price"><span>Price</span><input type="number" class="form-control gp-price" min="0" step="0.01"></label>
            <label class="gp-cell gp-cell-per"><span>Charged</span><select class="form-control gp-per">
                <option value="person">per person</option><option value="group">for the group</option></select></label>
            <button type="button" class="btn btn-secondary btn-sm gp-remove" aria-label="Remove this tier">✕</button>`;
        tr.querySelector('.gp-from').value = from;
        tr.querySelector('.gp-to').value = tier.to ?? from + 2;
        tr.querySelector('.gp-price').value = tier.price ?? '';
        tr.querySelector('.gp-per').value = tier.per === 'group' ? 'group' : 'person';
        body.appendChild(tr);
        refresh();
    }

    function readRows() {
        return [...el('gp_rows').querySelectorAll('.gp-row')].map(tr => ({
            from: tr.querySelector('.gp-from').value === '' ? NaN : Number(tr.querySelector('.gp-from').value),
            to: tr.querySelector('.gp-to').value === '' ? NaN : Number(tr.querySelector('.gp-to').value),
            price: tr.querySelector('.gp-price').value === '' ? NaN : Number(tr.querySelector('.gp-price').value),
            per: tr.querySelector('.gp-per').value,
        }));
    }

    /** The rules to save, or null when group pricing is off. Throws a message when they don't add up. */
    function read() {
        if (!el('gp_enabled')?.checked) return null;
        const unit = (el('gp_unit').value || 'people').trim().toLowerCase();
        if (!/^[a-z][a-z \-']{0,23}$/.test(unit)) throw new Error('Name what you are counting in a word or two, for example "people" or "passengers".');
        const tiers = readRows();
        if (!tiers.length) throw new Error('Add at least one price tier, or turn off pricing by number of people.');
        tiers.forEach((t, i) => {
            const label = `Tier ${i + 1}`;
            if (!Number.isInteger(t.from) || t.from < 1) throw new Error(`${label}: enter a whole number of ${unit} to start from.`);
            if (!Number.isInteger(t.to) || t.to < t.from) throw new Error(`${label}: "to" must be ${t.from} or more.`);
            if (t.to > 500) throw new Error(`${label}: the most you can set is 500 ${unit}.`);
            if (!Number.isFinite(t.price) || t.price < 0) throw new Error(`${label}: enter a price.`);
        });
        const sorted = [...tiers].sort((a, b) => a.from - b.from);
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i].from <= sorted[i - 1].to) throw new Error(`Tiers ${sorted[i - 1].from}–${sorted[i - 1].to} and ${sorted[i].from}–${sorted[i].to} overlap.`);
            if (sorted[i].from !== sorted[i - 1].to + 1) throw new Error(`There is a gap after ${sorted[i - 1].to} ${unit}. Start the next tier at ${sorted[i - 1].to + 1}.`);
        }
        return { type: 'party', unit, tiers: sorted };
    }

    function priceFor(rules, size) {
        const tier = rules.tiers.find(t => size >= t.from && size <= t.to);
        return tier ? (tier.per === 'person' ? tier.price * size : tier.price) : null;
    }

    function refresh() {
        const on = Boolean(el('gp_enabled')?.checked);
        el('gp_fields').hidden = !on;
        el('svc_price').disabled = on;
        el('svc_price_hint').hidden = !on;
        el('gp_add').disabled = el('gp_rows').children.length >= MAX_TIERS;
        const preview = el('gp_preview');
        const error = el('gp_error');
        preview.textContent = ''; error.textContent = '';
        if (!on) return;
        try {
            const rules = read();
            const sizes = new Set();
            rules.tiers.forEach(t => { sizes.add(t.from); sizes.add(t.to); });
            const examples = [...sizes].sort((a, b) => a - b).slice(0, 6)
                .map(n => `${n} ${n === 1 ? singular(rules.unit) : rules.unit} → ${money(priceFor(rules, n), currency())}`);
            preview.textContent = `Customers will pay: ${examples.join(' · ')}. They choose between ${rules.tiers[0].from} and ${rules.tiers[rules.tiers.length - 1].to} ${rules.unit} when booking.`;
        } catch (err) {
            error.textContent = err.message;
        }
    }

    function load(service) {
        const rules = service?.pricing_rules && service.pricing_rules.type === 'party' ? service.pricing_rules : null;
        el('svc_currency').value = service?.currency === 'USD' ? 'USD' : 'JMD';
        el('gp_enabled').checked = Boolean(rules);
        el('gp_unit').value = rules?.unit || 'people';
        el('gp_rows').innerHTML = '';
        if (rules) rules.tiers.forEach(addRow);
        refresh();
    }

    const escape = (text) => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    /** Price cell for the services table (HTML). */
    function priceLabel(service) {
        const code = service.currency === 'USD' ? 'USD' : 'JMD';
        const rules = service.pricing_rules && service.pricing_rules.type === 'party' ? service.pricing_rules : null;
        if (!rules) return escape(money(service.price, code));
        return rules.tiers.map(t => escape(`${t.from === t.to ? t.from : `${t.from}–${t.to}`} ${rules.unit}: ${money(t.price, code)} ${t.per === 'person' ? 'each' : 'total'}`)).join('<br>');
    }

    document.addEventListener('DOMContentLoaded', () => {
        if (!el('gp_enabled')) return;
        el('gp_enabled').addEventListener('change', () => {
            if (el('gp_enabled').checked && !el('gp_rows').children.length) {
                addRow({ from: 1, to: 4, price: Number(el('svc_price').value) || '', per: 'person' });
            }
            refresh();
        });
        el('gp_add').addEventListener('click', () => addRow());
        el('gp_rows').addEventListener('click', (e) => {
            if (e.target.closest('.gp-remove')) { e.target.closest('.gp-row').remove(); refresh(); }
        });
        el('gp_rows').addEventListener('input', refresh);
        el('gp_rows').addEventListener('change', refresh);
        el('gp_unit').addEventListener('input', refresh);
        el('svc_currency').addEventListener('change', refresh);
    });

    window.GroupPricing = { load, read, priceLabel, money };
})();
