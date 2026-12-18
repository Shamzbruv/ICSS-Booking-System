/**
 * Custom Domain add-on configuration.
 *
 * Everything commercial (prices, currency, PayPal plan, grace period) and every
 * infrastructure setting lives here and is read from the server environment only.
 * The browser never chooses a price or a plan: it only ever sees what this module
 * returns from the status endpoint.
 */

const DEFAULTS = Object.freeze({
    priceUsd: 24.99,          // What PayPal actually charges every month (USD).
    priceJmd: 4000,           // Advertised local equivalent of the add-on.
    basePriceJmd: 5000,       // Advertised base plan, used for the "J$9,000 total" line.
    graceDays: 7,             // Proposed: access kept for 7 days after a failed renewal (owner approval pending).
    pendingCheckoutHours: 3,  // An unapproved PayPal checkout is reused for this long.
    releaseAfterDays: 30,     // A disabled domain is removed from the provider after this many days.
    quarantineDays: 30,       // A released hostname cannot move to another business for this long.
    slots: 1,                 // Phase 1: one hostname per add-on.
});

function flag(value) {
    return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function platformOrigin(env = process.env) {
    const raw = String(env.PUBLIC_APP_URL || env.BASE_URL || 'https://icssbookings.com').trim();
    try { return new URL(raw).origin; } catch { return 'https://icssbookings.com'; }
}

function list(value) {
    return String(value || '').split(',').map(item => item.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean);
}

/** Hostnames the platform itself answers on. They can never be claimed or treated as a customer domain. */
function platformHosts(env = process.env) {
    const hosts = new Set(['icssbookings.com', 'www.icssbookings.com', 'localhost', '127.0.0.1']);
    try { hosts.add(new URL(platformOrigin(env)).hostname.toLowerCase()); } catch { /* ignore */ }
    list(env.PLATFORM_HOSTS).forEach(host => hosts.add(host));
    list(env.RAILWAY_PUBLIC_DOMAIN).forEach(host => hosts.add(host));
    list(env.CUSTOM_DOMAIN_ORIGIN_HOST).forEach(host => hosts.add(host));
    const target = String(env.CUSTOM_DOMAIN_CNAME_TARGET || '').trim().toLowerCase();
    if (target) hosts.add(target);
    return hosts;
}

/** Registrable domains owned by the platform: no subdomain of these can be claimed by a business. */
function platformDomains(env = process.env) {
    return new Set(['icssbookings.com', 'railway.app', 'up.railway.app', ...list(env.PLATFORM_DOMAINS)]);
}

function getCustomDomainConfig(env = process.env) {
    const basePlanId = String(env.PAYPAL_PLAN_ID || env.PAYPAL_TRIAL_PLAN_ID || '').trim();
    const provider = String(env.CUSTOM_DOMAIN_PROVIDER || 'cloudflare').trim().toLowerCase();
    return {
        enabled: flag(env.CUSTOM_DOMAINS_ENABLED),
        planId: String(env.PAYPAL_CUSTOM_DOMAIN_PLAN_ID || '').trim(),
        basePlanId,
        professionalPlanId: String(env.PAYPAL_PROFESSIONAL_PLAN_ID || "").trim(),
        priceUsd: positiveNumber(env.PAYPAL_CUSTOM_DOMAIN_PRICE_USD, DEFAULTS.priceUsd),
        currency: 'USD',
        priceJmd: positiveNumber(env.CUSTOM_DOMAIN_PRICE_JMD, DEFAULTS.priceJmd),
        basePriceJmd: positiveNumber(env.BASE_PLAN_PRICE_JMD, DEFAULTS.basePriceJmd),
        graceDays: Math.min(30, Math.max(0, Math.round(Number(String(env.CUSTOM_DOMAIN_GRACE_DAYS ?? '').trim() === '' ? DEFAULTS.graceDays : env.CUSTOM_DOMAIN_GRACE_DAYS)) || 0)),
        pendingCheckoutHours: DEFAULTS.pendingCheckoutHours,
        releaseAfterDays: positiveNumber(env.CUSTOM_DOMAIN_RELEASE_AFTER_DAYS, DEFAULTS.releaseAfterDays),
        quarantineDays: positiveNumber(env.CUSTOM_DOMAIN_QUARANTINE_DAYS, DEFAULTS.quarantineDays),
        slots: DEFAULTS.slots,
        autoCancelWhenBaseEnds: env.CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END === undefined ? true : flag(env.CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END),
        provider,
        cloudflare: {
            apiToken: String(env.CLOUDFLARE_API_TOKEN || '').trim(),
            zoneId: String(env.CLOUDFLARE_ZONE_ID || '').trim(),
        },
        cnameTarget: String(env.CUSTOM_DOMAIN_CNAME_TARGET || '').trim().toLowerCase().replace(/\.$/, ''),
        originSecret: String(env.CUSTOM_DOMAIN_ORIGIN_SECRET || '').trim(),
        previousOriginSecret: String(env.CUSTOM_DOMAIN_ORIGIN_SECRET_PREVIOUS || '').trim(),
        directHostRouting: flag(env.CUSTOM_DOMAIN_DIRECT_HOST_ROUTING),
        platformOrigin: platformOrigin(env),
        supportEmail: String(env.SUPPORT_EMAIL || env.ADMIN_EMAIL || 'support@icssbookings.com').trim(),
        production: env.NODE_ENV === 'production',
    };
}

/**
 * Problems that must block taking money. Checked again against PayPal's live plan
 * before every checkout (see customDomainBilling.assertPlanMatchesConfig).
 */
function checkoutConfigProblems(config = getCustomDomainConfig()) {
    const problems = [];
    if (!config.enabled) problems.push('Custom domains are switched off.');
    if (!config.planId) problems.push('PAYPAL_CUSTOM_DOMAIN_PLAN_ID is not set.');
    if (config.planId && config.basePlanId && config.planId === config.basePlanId) problems.push('The custom domain plan must not be the signup plan.');
    if (config.planId && config.professionalPlanId && config.planId === config.professionalPlanId) problems.push("The upgrade plan must be different from the Professional subscription.");
    if (!(config.priceUsd > 0)) problems.push('PAYPAL_CUSTOM_DOMAIN_PRICE_USD must be a positive amount.');
    if (!process.env.PAYPAL_CLIENT_ID || !process.env.PAYPAL_SECRET) problems.push('PayPal API credentials are not configured.');
    if (!process.env.PAYPAL_WEBHOOK_ID) problems.push('PAYPAL_WEBHOOK_ID is not configured, so renewals could not be tracked.');
    return problems;
}

function provisioningConfigProblems(config = getCustomDomainConfig()) {
    const problems = [];
    if (config.provider === 'cloudflare') {
        if (!config.cloudflare.apiToken) problems.push('CLOUDFLARE_API_TOKEN is not set.');
        if (!config.cloudflare.zoneId) problems.push('CLOUDFLARE_ZONE_ID is not set.');
    } else if (config.provider === 'mock') {
        if (config.production && !flag(process.env.CUSTOM_DOMAIN_ALLOW_MOCK_PROVIDER)) problems.push('The mock domain provider cannot be used in production.');
    } else {
        problems.push(`Unknown CUSTOM_DOMAIN_PROVIDER "${config.provider}".`);
    }
    if (!config.cnameTarget) problems.push('CUSTOM_DOMAIN_CNAME_TARGET is not set.');
    if (!config.directHostRouting && config.originSecret.length < 32) problems.push('CUSTOM_DOMAIN_ORIGIN_SECRET must be at least 32 characters.');
    return problems;
}

module.exports = {
    DEFAULTS, getCustomDomainConfig, checkoutConfigProblems, provisioningConfigProblems,
    platformHosts, platformDomains, platformOrigin,
};
