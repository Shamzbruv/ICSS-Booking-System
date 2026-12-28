// Prices on the booking page and website. Mirrors server/services/partyPricing.js, which works the
// price out again when the booking is made (test/service-pricing.test.js keeps the two in step).

const SYMBOLS = { JMD: 'J$', USD: 'US$' };

export function currencyOf(service) {
  return String(service?.currency || 'JMD').toUpperCase();
}

export function formatMoney(amount, currency = 'JMD') {
  const code = String(currency || 'JMD').toUpperCase();
  const value = Math.round(Number(amount || 0) * 100) / 100;
  const symbol = SYMBOLS[code] || `${code} `;
  return symbol + value.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

export function partyRules(service) {
  const rules = service?.pricing_rules;
  return rules && rules.type === 'party' && Array.isArray(rules.tiers) && rules.tiers.length ? rules : null;
}

/** { total, partySize, unitPrice, per, unit, note } for a party size, or null when it is out of range. */
export function quoteServicePrice(service, partySize) {
  const currency = currencyOf(service);
  const rules = partyRules(service);
  if (!rules) {
    return { total: Math.round(Math.max(0, Number(service?.price || 0)) * 100) / 100, currency, partySize: null, unitPrice: null, per: null, unit: null, note: null };
  }
  const size = Number(partySize);
  if (!Number.isInteger(size) || size < rules.min || size > rules.max) return null;
  const tier = rules.tiers.find((t) => size >= t.from && size <= t.to);
  const total = Math.round((tier.per === 'person' ? tier.price * size : tier.price) * 100) / 100;
  const counted = `${size} ${size === 1 ? unitSingular(rules.unit) : rules.unit}`;
  const note = tier.per === 'person'
    ? `${counted} × ${formatMoney(tier.price, currency)}`
    : `${counted} · group rate`;
  return { total, currency, partySize: size, unitPrice: tier.price, per: tier.per, unit: rules.unit, note };
}

/** Singular label for one of the units: "passengers" → "passenger", "people" → "person". */
export function unitSingular(unit) {
  const word = String(unit || 'people');
  if (word === 'people') return 'person';
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

/** Short price for a service card: "US$50", "Free", "From US$20 / passenger", "From J$12,000". */
export function servicePriceLabel(service, { free = 'Free' } = {}) {
  if (!service) return formatMoney(0);
  const currency = currencyOf(service);
  const rules = partyRules(service);
  if (!rules) {
    const price = Number(service.price || 0);
    return price === 0 ? free : formatMoney(price, currency);
  }
  if (rules.tiers.every((t) => t.per === 'person')) {
    const prices = rules.tiers.map((t) => t.price);
    const low = Math.min(...prices);
    const each = `${formatMoney(low, currency)} / ${unitSingular(rules.unit)}`;
    return Math.max(...prices) === low ? each : `From ${each}`;
  }
  const lowest = Math.min(...rules.tiers.map((t) => (t.per === 'person' ? t.price * t.from : t.price)));
  return `From ${formatMoney(lowest, currency)}`;
}

/** One line per tier, for the price breakdown under the people picker. */
export function tierLines(service) {
  const rules = partyRules(service);
  if (!rules) return [];
  const currency = currencyOf(service);
  return rules.tiers.map((t) => {
    const range = t.from === t.to ? `${t.from}` : `${t.from}–${t.to}`;
    return `${range} ${rules.unit}: ${formatMoney(t.price, currency)} ${t.per === 'person' ? `per ${unitSingular(rules.unit)}` : 'for the group'}`;
  });
}
