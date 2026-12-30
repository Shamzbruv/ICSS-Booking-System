/**
 * Payment Gateway Catalog
 *
 * Every tenant-facing payment option is "pre-wired" here. A tenant activates a
 * gateway by pasting the details from their own merchant profile (a hosted
 * payment link, or a wallet handle) in Admin → Settings → Payment Gateways.
 * No platform-level API keys are required, so a tenant can be live in minutes.
 *
 * Two kinds of gateway exist:
 *   - 'link'    → the customer is sent to the tenant's hosted checkout page
 *                 (amount + booking reference pre-filled where supported).
 *                 The booking stays `pending_payment` until the tenant verifies it.
 *   - 'receipt' → the customer pays outside the site (wallet / bank) and uploads
 *                 a screenshot. The booking stays `pending_manual_confirmation`.
 *
 * Wallet-style ('receipt') methods each describe their recipient field below
 * (label, example, how it is checked), so adding a new app is one entry here:
 * the settings page, booking page, shop and validation all read this catalog.
 *
 * A business can offer several methods at once (payment_settings.checkout_methods);
 * the customer picks one when booking. See checkoutMethodsFor().
 *
 * PayPal and bank transfer keep their original dedicated columns
 * (paypal_payment_link / manual_payment_enabled) for backwards compatibility.
 * The newer gateways live in tenants.payment_settings.gateways.<key>.
 */

// ── Recipient checks for wallet-style methods (return the cleaned value or '' when invalid) ──
function atHandle(min, max) {
    const pattern = new RegExp(`^@?[A-Za-z0-9._-]{${min},${max}}$`);
    return (value) => (pattern.test(value) ? (value.startsWith('@') ? value : `@${value}`) : '');
}

function emailOrUsPhone(value) {
    const text = value.trim();
    if (/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(text) && text.length <= 120) return text.toLowerCase();
    if (/^[+\d\s().-]+$/.test(text)) {
        let digits = text.replace(/\D/g, '');
        if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
        if (digits.length === 10) return `+1 ${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
    }
    return '';
}

function cashtag(value) {
    const tag = value.replace(/\s+/g, '').replace(/^\$/, '');
    return /^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(tag) ? `$${tag}` : '';
}

function httpsOn(hosts) {
    return (value) => (isSafeHttpsUrl(value) && hostMatches(value, hosts) ? value : '');
}

function personName(value) {
    const name = value.replace(/\s+/g, ' ').trim();
    return /^[\p{L}][\p{L} .'’-]{1,79}$/u.test(name) ? name : '';
}

const GATEWAYS = {
    paypal: {
        key: 'paypal',
        label: 'PayPal',
        kind: 'link',
        legacy: true,
        currency: 'USD',
        summary: 'International cards and PayPal balances. Amounts are converted to USD automatically.'
    },
    fygaro: {
        key: 'fygaro',
        label: 'Fygaro',
        kind: 'link',
        linkHosts: ['fygaro.com'],
        defaultAmountParam: 'amount',
        defaultReferenceParam: 'client_note',
        summary: 'Caribbean card payments (Visa / Mastercard) through a Fygaro payment link.'
    },
    easypay: {
        key: 'easypay',
        label: 'EasyPay',
        kind: 'link',
        defaultAmountParam: 'amount',
        defaultReferenceParam: 'reference',
        summary: 'Card payments through your EasyPay hosted checkout or payment link.'
    },
    fac: {
        key: 'fac',
        label: 'First Atlantic Commerce / PowerTranz',
        kind: 'link',
        defaultAmountParam: '',
        defaultReferenceParam: '',
        summary: 'Bank-grade card processing (NCB / FAC) through a hosted payment page link.'
    },
    lynk: {
        key: 'lynk',
        label: 'Lynk',
        kind: 'receipt',
        currency: 'JMD',
        icon: '📲',
        summary: 'Jamaica’s mobile wallet. Customers send the payment to your Lynk handle and upload the confirmation.',
        recipient: { label: 'Lynk handle', placeholder: '@yourbusiness', normalize: atHandle(2, 60), error: 'enter your handle, for example @yourbusiness.' },
        accountNameLabel: 'Account name'
    },
    zelle: {
        key: 'zelle',
        label: 'Zelle',
        kind: 'receipt',
        currency: 'USD',
        icon: '⚡',
        summary: 'US bank-to-bank payments. Customers send to your Zelle email or US mobile number and upload the confirmation.',
        steps: [
            'Enrol in Zelle through your US bank’s app (or the Zelle app) with an email address or US mobile number.',
            'Enter that email or number below, with the name customers will see when they send.',
            'Customers send the amount in their bank app and upload the confirmation screenshot. Approve it from Bookings.'
        ],
        recipient: { label: 'Zelle email or US mobile number', placeholder: 'payments@yourbusiness.com', normalize: emailOrUsPhone, error: 'enter the email address or US mobile number enrolled in Zelle.' },
        accountNameLabel: 'Name enrolled in Zelle'
    },
    cashapp: {
        key: 'cashapp',
        label: 'Cash App',
        kind: 'receipt',
        currency: 'USD',
        icon: '💵',
        summary: 'US mobile payments. Customers pay your $Cashtag and upload the confirmation.',
        steps: [
            'Open Cash App and tap your profile to find your $Cashtag.',
            'Enter it below. Customers get a button that opens your Cash App page.',
            'Customers send the amount, add the booking reference in the note and upload the confirmation. Approve it from Bookings.'
        ],
        recipient: { label: '$Cashtag', placeholder: '$YourBusiness', normalize: cashtag, error: 'enter your $Cashtag, for example $YourBusiness.' },
        accountNameLabel: 'Display name (optional)',
        payLink: (handle) => `https://cash.app/${encodeURIComponent(handle).replace('%24', '$')}`
    },
    venmo: {
        key: 'venmo',
        label: 'Venmo',
        kind: 'receipt',
        currency: 'USD',
        icon: '💙',
        summary: 'US mobile payments. Customers pay your Venmo username with the amount and reference filled in, then upload the confirmation.',
        steps: [
            'Open Venmo and tap your profile to find your username (it starts with @).',
            'Enter it below. Customers get a button that opens Venmo with the amount and booking reference filled in.',
            'Customers upload the confirmation after paying. Approve it from Bookings.'
        ],
        recipient: { label: 'Venmo username', placeholder: '@YourBusiness', normalize: atHandle(5, 30), error: 'enter your Venmo username, for example @YourBusiness.' },
        accountNameLabel: 'Display name (optional)',
        // Venmo's documented payment link: venmo.com/<username>?txn=pay&amount=…&note=…
        payLink: (handle) => `https://venmo.com/${encodeURIComponent(handle.replace(/^@/, ''))}`,
        payLinkParams: { fixed: { txn: 'pay' }, amount: 'amount', note: 'note' }
    },
    wise: {
        key: 'wise',
        label: 'Wise',
        kind: 'receipt',
        currency: 'USD',
        icon: '🌍',
        summary: 'International transfers. Customers pay through your Wise payment link (in US$) and upload the confirmation.',
        steps: [
            'In Wise, open Get paid (or Quick Pay for business accounts) and copy your reusable payment link.',
            'Paste it below. Customers get a button that opens it.',
            'Customers pay the amount shown, then upload the confirmation. Approve it from Bookings.'
        ],
        recipient: { label: 'Wise payment link', placeholder: 'https://wise.com/pay/…', normalize: httpsOn(['wise.com', 'transferwise.com']), error: 'paste the payment link from your Wise account (it starts with https://wise.com/).' },
        accountNameLabel: 'Account name (optional)',
        payLink: (handle) => handle
    },
    remittance: {
        key: 'remittance',
        label: 'Western Union / MoneyGram',
        kind: 'receipt',
        currencies: ['USD', 'JMD'],
        icon: '🏧',
        summary: 'Money transfer from anywhere. Customers send to your name for pickup or deposit and upload the receipt with the tracking number.',
        steps: [
            'Enter your full legal name exactly as it appears on your ID, and where you collect the money.',
            'Choose the currency you collect in.',
            'Customers send through Western Union, MoneyGram or a similar service and upload the receipt showing the tracking number (MTCN). Approve it from Bookings once you have collected.'
        ],
        recipient: { label: 'Receiver’s full name (as on your ID)', placeholder: 'Jane A. Brown', normalize: personName, error: 'enter your full name as it appears on your ID.' },
        location: { label: 'Collect in (country, parish or city)', placeholder: 'Jamaica, Kingston' }
    },
    on_site: {
        key: 'on_site',
        label: 'Pay on site',
        kind: 'offline',
        bookingOnly: true,
        icon: '🤝',
        summary: 'Customers pay in person (cash, card or however you accept) when they arrive. The booking is confirmed straight away.',
        steps: [
            'Switch it on, then tick it under "Payment methods customers can choose".',
            'Optionally say what you accept, e.g. "Cash (J$ or US$) or card at the front desk".',
            'The booking is confirmed straight away and shows "Collect … on site" in Bookings. Marking it Completed records the payment as paid; marking it No-show records it as unpaid.'
        ],
        defaultInstructions: 'Pay in person when you arrive.'
    },
    manual: {
        key: 'manual',
        label: 'Bank Transfer',
        kind: 'receipt',
        legacy: true,
        summary: 'Customers transfer to your bank account and upload the receipt.'
    }
};

/** Gateways stored inside payment_settings.gateways (not legacy columns). */
const MODERN_GATEWAY_KEYS = Object.keys(GATEWAYS).filter((key) => !GATEWAYS[key].legacy);
const PAYMENT_MODES = ['none', ...Object.keys(GATEWAYS)];
const SERVICE_PAYMENT_MODES = ['tenant_default', ...PAYMENT_MODES];

function getGateway(key) {
    return GATEWAYS[key] || null;
}

function isLinkGateway(mode) {
    return GATEWAYS[mode]?.kind === 'link';
}

function isReceiptGateway(mode) {
    return GATEWAYS[mode]?.kind === 'receipt';
}

/** Paid in person at the appointment (no upfront payment, nothing to verify before confirming). */
function isOnSiteGateway(mode) {
    return GATEWAYS[mode]?.kind === 'offline';
}

function readGatewaySettings(tenant, key) {
    const settings = tenant?.payment_settings || {};
    const gateways = settings.gateways || {};
    return gateways[key] || {};
}

/** True when the tenant has switched a gateway on AND supplied what it needs. */
function isGatewayEnabled(tenant, key) {
    if (!tenant) return false;
    if (key === 'paypal') return Boolean(tenant.paypal_payments_enabled && tenant.paypal_payment_link);
    if (key === 'manual') return Boolean(tenant.manual_payment_enabled);
    const gateway = GATEWAYS[key];
    if (!gateway) return false;
    const config = readGatewaySettings(tenant, key);
    if (!config.enabled) return false;
    if (gateway.kind === 'link') return Boolean(config.link);
    if (gateway.kind === 'receipt') return Boolean(config.handle);
    if (gateway.kind === 'offline') return true;
    return false;
}

function cleanString(value, max = 300) {
    return String(value ?? '').trim().slice(0, max);
}

function isSafeHttpsUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

function hostMatches(url, hosts) {
    if (!hosts || hosts.length === 0) return true;
    try {
        const host = new URL(url).hostname.toLowerCase();
        return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
    } catch {
        return false;
    }
}

/**
 * Validate + normalise the gateway block submitted from the settings page.
 * Returns { gateways } or throws an Error with a user-facing message.
 */
function normalizeGatewaySettings(input = {}, existing = {}) {
    const result = { ...existing };

    for (const key of MODERN_GATEWAY_KEYS) {
        if (input[key] === undefined) continue;
        const gateway = GATEWAYS[key];
        const raw = input[key] || {};
        const next = {
            enabled: Boolean(raw.enabled),
            instructions: cleanString(raw.instructions, 600)
        };

        if (gateway.kind === 'link') {
            const link = cleanString(raw.link, 500);
            if (link && !isSafeHttpsUrl(link)) {
                throw new Error(`${gateway.label}: the payment link must start with https://`);
            }
            if (link && !hostMatches(link, gateway.linkHosts)) {
                throw new Error(`${gateway.label}: paste the payment link from your ${gateway.label} dashboard (it should be on ${gateway.linkHosts.join(' or ')}).`);
            }
            const paramPattern = /^[A-Za-z0-9_.-]{0,40}$/;
            const amountParam = raw.amountParam === undefined ? gateway.defaultAmountParam : cleanString(raw.amountParam, 40);
            const referenceParam = raw.referenceParam === undefined ? gateway.defaultReferenceParam : cleanString(raw.referenceParam, 40);
            if (!paramPattern.test(amountParam) || !paramPattern.test(referenceParam)) {
                throw new Error(`${gateway.label}: URL parameter names may only contain letters, numbers, dots, dashes and underscores.`);
            }
            next.link = link;
            next.amountParam = amountParam;
            next.referenceParam = referenceParam;
            next.merchantId = cleanString(raw.merchantId, 120);
            // The currency the link was set up to charge in (JMD unless the business says USD).
            const linkCurrency = String(raw.currency || existing[key]?.currency || 'JMD').trim().toUpperCase();
            if (!['JMD', 'USD'].includes(linkCurrency)) throw new Error(`${gateway.label}: choose JMD or USD for the link currency.`);
            next.currency = linkCurrency;
            if (next.enabled && !link) {
                throw new Error(`${gateway.label}: add your payment link before enabling it.`);
            }
        } else if (gateway.kind === 'receipt') {
            const spec = gateway.recipient;
            const typed = cleanString(raw.handle, 300);
            const handle = typed ? spec.normalize(typed) : '';
            if (typed && !handle) throw new Error(`${gateway.label}: ${spec.error}`);
            next.handle = handle;
            next.accountName = cleanString(raw.accountName, 120);
            if (gateway.location) next.location = cleanString(raw.location, 120);
            if (gateway.currencies) {
                // A blank choice (a form that never had one saved) keeps the saved currency, or the first one.
                const chosen = String(raw.currency || existing[key]?.currency || gateway.currencies[0]).trim().toUpperCase();
                if (!gateway.currencies.includes(chosen)) throw new Error(`${gateway.label}: choose ${gateway.currencies.join(' or ')}.`);
                next.currency = chosen;
            }
            if (next.enabled && !next.handle) {
                throw new Error(`${gateway.label}: add your ${spec.label.replace(/ \(.*\)$/, '')} before enabling it.`);
            }
            if (next.enabled && gateway.location && !next.location) {
                throw new Error(`${gateway.label}: add where you collect the money before enabling it.`);
            }
        }

        result[key] = next;
    }

    return result;
}

/** Build the hosted checkout URL for a link gateway. */
function buildCheckoutUrl(tenant, mode, { amount, currency, reference }) {
    const config = readGatewaySettings(tenant, mode);
    if (!config.link) return null;
    let url;
    try {
        url = new URL(config.link);
    } catch {
        return null;
    }
    const amountValue = Number(amount || 0).toFixed(2);
    if (config.amountParam) url.searchParams.set(config.amountParam, amountValue);
    if (config.referenceParam && reference) url.searchParams.set(config.referenceParam, reference);
    if (currency && config.amountParam && !url.searchParams.has('currency')) {
        // Most hosted pages ignore unknown params; passing currency helps the ones that read it.
        url.searchParams.set('currency', String(currency).toUpperCase());
    }
    return url.toString();
}

/** The currency a wallet method moves money in: fixed (Zelle US$, Lynk J$), chosen, or null (bank transfer). */
function receiptCurrency(gateway, config = {}) {
    if (gateway.currency) return gateway.currency;
    if (gateway.currencies) return gateway.currencies.includes(config.currency) ? config.currency : gateway.currencies[0];
    return null;
}

/** What a customer needs to pay a wallet-style method. */
function receiptDetails(gateway, config = {}) {
    const details = { handle: config.handle };
    if (gateway.recipient) details.recipientLabel = gateway.recipient.label;
    if (config.accountName) details.accountName = config.accountName;
    if (gateway.location && config.location) details.location = config.location;
    if (gateway.icon) details.icon = gateway.icon;
    if (gateway.payLink && config.handle) {
        details.payLink = gateway.payLink(config.handle);
        if (gateway.payLinkParams) details.payLinkParams = gateway.payLinkParams;
    }
    return details;
}

/**
 * Methods a customer may choose for a service, in order (the first is preselected).
 * A service set to one method offers only that one; "Use business default" offers
 * every method the business ticked in Settings, or just its default method when it
 * has not ticked any. Methods that are switched off or not set up are left out.
 */
function checkoutMethodsFor(tenant, service) {
    const mode = service?.payment_mode;
    if (mode && mode !== 'tenant_default') {
        return mode !== 'none' && isGatewayEnabled(tenant, mode) ? [mode] : [];
    }
    const preferred = tenant?.default_payment_mode;
    const chosen = Array.isArray(tenant?.payment_settings?.checkout_methods) && tenant.payment_settings.checkout_methods.length
        ? tenant.payment_settings.checkout_methods
        : [preferred];
    const ordered = chosen.includes(preferred) ? [preferred, ...chosen] : chosen;
    return [...new Set(ordered)].filter((key) => GATEWAYS[key] && isGatewayEnabled(tenant, key));
}

/** Clean the list of methods the business lets customers choose from. */
function normalizeCheckoutMethods(list) {
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map(String))].filter((key) => GATEWAYS[key]).slice(0, Object.keys(GATEWAYS).length);
}

/** The settings page's description of each method (no functions, nothing secret). */
function gatewayCatalog() {
    return Object.values(GATEWAYS).map((g) => ({
        key: g.key, label: g.label, kind: g.kind, summary: g.summary, icon: g.icon || '',
        defaultAmountParam: g.defaultAmountParam || '',
        defaultReferenceParam: g.defaultReferenceParam || '',
        linkHosts: g.linkHosts || [],
        legacy: Boolean(g.legacy),
        currency: g.currency || null,
        currencies: g.currencies || null,
        steps: g.steps || null,
        recipient: g.recipient ? { label: g.recipient.label, placeholder: g.recipient.placeholder } : null,
        accountNameLabel: g.accountNameLabel || null,
        bookingOnly: Boolean(g.bookingOnly),
        defaultInstructions: g.defaultInstructions || null,
        location: g.location || null
    }));
}

/**
 * Safe, public subset for the booking page. Never exposes merchant ids or links
 * (the server builds checkout URLs), only what a customer needs to see.
 */
function publicGatewaySummary(tenant) {
    const summary = {};
    for (const key of Object.keys(GATEWAYS)) {
        const gateway = GATEWAYS[key];
        const enabled = isGatewayEnabled(tenant, key);
        const entry = { key, label: gateway.label, kind: gateway.kind, enabled };
        if (enabled && !gateway.legacy) {
            const config = readGatewaySettings(tenant, key);
            if (config.instructions) entry.instructions = config.instructions;
            if (gateway.kind === 'link') entry.currency = config.currency || 'JMD';
            else {
                const currency = receiptCurrency(gateway, config);
                if (currency) entry.currency = currency;
            }
            if (gateway.kind === 'receipt') Object.assign(entry, receiptDetails(gateway, config));
            else if (gateway.icon) entry.icon = gateway.icon;
        }
        summary[key] = entry;
    }
    return summary;
}

module.exports = {
    GATEWAYS,
    MODERN_GATEWAY_KEYS,
    PAYMENT_MODES,
    SERVICE_PAYMENT_MODES,
    getGateway,
    isLinkGateway,
    isReceiptGateway,
    isGatewayEnabled,
    readGatewaySettings,
    normalizeGatewaySettings,
    buildCheckoutUrl,
    publicGatewaySummary,
    receiptCurrency,
    isOnSiteGateway,
    receiptDetails,
    checkoutMethodsFor,
    normalizeCheckoutMethods,
    gatewayCatalog
};
