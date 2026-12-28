/**
 * Service currency and group pricing.
 *
 * A service is priced in JMD or USD. It may also be priced by the number of people (an airport
 * transfer, a tour, a class): the business sets tiers such as "1–3 people: US$25 per person",
 * "4–6 people: US$20 per person", "7–10 people: US$150 for the group". The customer chooses how
 * many people; the price is always worked out here on the server, never taken from the page.
 *
 * frontend/src/utils/servicePricing.js mirrors quoteServicePrice for the live total on the booking
 * page; test/service-pricing.test.js checks that both give the same answers.
 */

const CURRENCIES = ['JMD', 'USD'];
const CURRENCY_SYMBOLS = { JMD: 'J$', USD: 'US$' };
const MAX_TIERS = 10;
const MAX_PARTY = 500;
const MAX_PRICE = 10000000;

function badRequest(message) {
    return Object.assign(new Error(message), { status: 400 });
}

/** JMD or USD. Blank means the fallback; anything else is refused. */
function normalizeCurrency(value, fallback = 'JMD') {
    const code = String(value ?? '').trim().toUpperCase();
    if (!code) return fallback;
    if (!CURRENCIES.includes(code)) throw badRequest('Choose JMD or USD for the price.');
    return code;
}

function roundMoney(value) {
    return Math.round(Number(value) * 100) / 100;
}

function formatMoney(amount, currency = 'JMD') {
    const code = String(currency || 'JMD').toUpperCase();
    const symbol = CURRENCY_SYMBOLS[code] || `${code} `;
    const value = roundMoney(amount || 0);
    return symbol + value.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(value) ? 0 : 2, maximumFractionDigits: 2 });
}

/**
 * Validate the group pricing a business saved. Returns null (no group pricing) or
 * { type: 'party', unit, min, max, tiers: [{ from, to, price, per }] }.
 * Tiers are sorted and must follow each other with no gaps or overlaps, so every
 * party size between min and max has exactly one price.
 */
function normalizePricingRules(input) {
    if (input == null || input === false || input === '') return null;
    if (typeof input === 'string') {
        try { input = JSON.parse(input); } catch { throw badRequest('The group pricing could not be read.'); }
    }
    if (typeof input !== 'object' || input.enabled === false) return null;

    const unit = String(input.unit ?? 'people').trim().replace(/\s+/g, ' ').toLowerCase() || 'people';
    if (unit.length > 24 || !/^[a-z][a-z \-']*$/.test(unit)) throw badRequest('Name what you are counting in a word or two, for example "people" or "passengers".');

    const raw = Array.isArray(input.tiers) ? input.tiers : [];
    if (!raw.length) throw badRequest('Add at least one price tier, or turn off pricing by number of people.');
    if (raw.length > MAX_TIERS) throw badRequest(`Use at most ${MAX_TIERS} price tiers.`);

    const tiers = raw.map((tier, index) => {
        const label = `Tier ${index + 1}`;
        const from = Number(tier?.from);
        const to = Number(tier?.to);
        const price = Number(tier?.price);
        const per = tier?.per === 'group' ? 'group' : tier?.per === 'person' ? 'person' : null;
        if (!Number.isInteger(from) || from < 1 || from > MAX_PARTY) throw badRequest(`${label}: "from" must be a whole number between 1 and ${MAX_PARTY}.`);
        if (!Number.isInteger(to) || to < from || to > MAX_PARTY) throw badRequest(`${label}: "to" must be a whole number from ${from} up to ${MAX_PARTY}.`);
        if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) throw badRequest(`${label}: enter a price of 0 or more.`);
        if (!per) throw badRequest(`${label}: choose "per person" or "for the group".`);
        return { from, to, price: roundMoney(price), per };
    }).sort((a, b) => a.from - b.from);

    for (let i = 1; i < tiers.length; i++) {
        const before = tiers[i - 1];
        const tier = tiers[i];
        if (tier.from <= before.to) throw badRequest(`Price tiers overlap: ${before.from}–${before.to} and ${tier.from}–${tier.to}.`);
        if (tier.from !== before.to + 1) throw badRequest(`Price tiers leave a gap after ${before.to}. The next tier should start at ${before.to + 1}.`);
    }

    return { type: 'party', unit, min: tiers[0].from, max: tiers[tiers.length - 1].to, tiers };
}

/** "passengers" → "passenger", "people" → "person" (for a party of one). */
function unitSingular(unit) {
    const word = String(unit || 'people');
    if (word === 'people') return 'person';
    return word.endsWith('s') ? word.slice(0, -1) : word;
}

function activeRules(service) {
    const rules = service?.pricing_rules;
    return rules && rules.type === 'party' && Array.isArray(rules.tiers) && rules.tiers.length ? rules : null;
}

/**
 * The price of a service for a party size.
 * Returns { total, currency, partySize, unitPrice, per, unit, note }.
 * Throws a 400 when the service is priced by people and the party size is missing or out of range.
 */
function quoteServicePrice(service, partySize) {
    const currency = normalizeCurrency(service?.currency, 'JMD');
    const rules = activeRules(service);
    if (!rules) {
        return { total: roundMoney(Math.max(0, Number(service?.price || 0))), currency, partySize: null, unitPrice: null, per: null, unit: null, note: null };
    }
    const size = Number(partySize);
    if (!Number.isInteger(size) || size < rules.min || size > rules.max) {
        throw badRequest(rules.min === rules.max
            ? `This service is booked for ${rules.min} ${rules.unit}.`
            : `Choose between ${rules.min} and ${rules.max} ${rules.unit}.`);
    }
    const tier = rules.tiers.find(t => size >= t.from && size <= t.to);
    const total = roundMoney(tier.per === 'person' ? tier.price * size : tier.price);
    const counted = `${size} ${size === 1 ? unitSingular(rules.unit) : rules.unit}`;
    const note = tier.per === 'person'
        ? `${counted} × ${formatMoney(tier.price, currency)}`
        : `${counted} · group rate`;
    return { total, currency, partySize: size, unitPrice: tier.price, per: tier.per, unit: rules.unit, note };
}

/** Convert between JMD and USD at the platform rate (JMD per US$1). */
function convertMoney(amount, from, to, jmdPerUsd) {
    const source = String(from || 'JMD').toUpperCase();
    const target = String(to || 'JMD').toUpperCase();
    if (source === target) return roundMoney(amount);
    if (source === 'USD' && target === 'JMD') return roundMoney(amount * jmdPerUsd);
    if (source === 'JMD' && target === 'USD') return roundMoney(amount / jmdPerUsd);
    throw new Error(`Cannot convert ${source} to ${target}.`);
}

module.exports = {
    CURRENCIES, normalizeCurrency, formatMoney, roundMoney,
    normalizePricingRules, quoteServicePrice, convertMoney, MAX_PARTY,
};
