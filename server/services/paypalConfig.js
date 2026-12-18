const DEFAULT_TRIAL_DAYS = 7;
const DEFAULT_MONTHLY_PRICE_USD = 31.67;
const VALID_INTERNAL_PLAN_IDS = new Set(['starter', 'pro', 'enterprise']);

const PROFESSIONAL_PRICE_USD = 56.66;

function getPayPalSignupConfig(tier = "standard") {
    const configuredPlanId = String(
        process.env.PAYPAL_PLAN_ID ||
        process.env.PAYPAL_TRIAL_PLAN_ID || ''
    ).trim();

    const configuredClientId = String(process.env.PAYPAL_CLIENT_ID || '').trim();
    const trialDays = Number(process.env.PAYPAL_TRIAL_DAYS || DEFAULT_TRIAL_DAYS);
    const monthlyPrice = Number(process.env.PAYPAL_MONTHLY_PRICE_USD || DEFAULT_MONTHLY_PRICE_USD);

    if (tier === "professional") return {
        planId: String(process.env.PAYPAL_PROFESSIONAL_PLAN_ID || "").trim(),
        clientId: configuredClientId,
        trialDays: 0,
        monthlyPriceUsd: PROFESSIONAL_PRICE_USD,
        internalPlanId: "starter"
    };

    return {
        planId: configuredPlanId,
        clientId: configuredClientId,
        trialDays: Number.isFinite(trialDays) && trialDays > 0 ? trialDays : DEFAULT_TRIAL_DAYS,
        monthlyPriceUsd: Number.isFinite(monthlyPrice) && monthlyPrice > 0 ? monthlyPrice : DEFAULT_MONTHLY_PRICE_USD,
        internalPlanId: 'starter'
    };
}

function normalizeInternalSignupPlanId(planId) {
    const normalized = String(planId || '').trim().toLowerCase();
    if (normalized === 'trial' || normalized === 'monthly') {
        return 'starter';
    }
    if (VALID_INTERNAL_PLAN_IDS.has(normalized)) {
        return normalized;
    }
    return 'starter';
}

function isConfiguredTrialPlan(planId) {
    if (!planId) return false;
    return String(planId).trim() === getPayPalSignupConfig().planId;
}

// Check the exact merchant plan before allowing Professional checkout. Paid introductory
// cycles are rejected to avoid a second monthly-sized charge only days after signup.
function validateProfessionalPlan(plan) {
    const cycles = Array.isArray(plan?.billing_cycles) ? plan.billing_cycles : [];
    const regular = cycles.filter(c => c.tenure_type === 'REGULAR');
    const price = regular[0]?.pricing_scheme?.fixed_price;
    const trials = cycles.filter(c => c.tenure_type === 'TRIAL');
    if (plan?.status !== 'ACTIVE' || regular.length !== 1 ||
        regular[0].frequency?.interval_unit !== 'MONTH' ||
        Number(regular[0].frequency?.interval_count) !== 1 ||
        Number(regular[0].total_cycles) !== 0 || price?.currency_code !== 'USD' ||
        Number(price?.value) !== PROFESSIONAL_PRICE_USD ||
        Number(plan.payment_preferences?.setup_fee?.value || 0) !== 0) {
        throw Object.assign(new Error('Professional PayPal plan must be active and charge US$56.66 each month without a setup fee.'), {status:503});
    }
    let trialDays = 0;
    for (const trial of trials) {
        if (trial.frequency?.interval_unit !== 'DAY' || Number(trial.pricing_scheme?.fixed_price?.value || 0) !== 0 ||
            !Number.isInteger(Number(trial.total_cycles)) || Number(trial.total_cycles) < 1) {
            throw Object.assign(new Error('Professional PayPal plan has an unsupported introductory charge or trial.'), {status:503});
        }
        trialDays += Number(trial.frequency.interval_count) * Number(trial.total_cycles);
    }
    if (!Number.isFinite(trialDays) || trialDays < 0 || trialDays > 7) {
        throw Object.assign(new Error('Professional PayPal trial must be at most seven free days.'), {status:503});
    }
    return trialDays;
}

function signupConfigForPending(pending) {
    const professional = pending.signup_tier === 'professional';
    const config = getPayPalSignupConfig(professional ? 'professional' : 'standard');
    return {
        ...config,
        planId: pending.paypal_checkout_plan_id || (professional ? '' : config.planId),
        trialDays: pending.paypal_checkout_trial_days ?? config.trialDays,
    };
}

module.exports = {
    PROFESSIONAL_PRICE_USD, validateProfessionalPlan, signupConfigForPending,
    getPayPalSignupConfig,
    normalizeInternalSignupPlanId,
    isConfiguredTrialPlan
};
