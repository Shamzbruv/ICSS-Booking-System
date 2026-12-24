const axios = require('axios');

/** Live only when PAYPAL_ENV (or Railway's PAYPAL_ENVIRONMENT) says live/production; sandbox otherwise. */
function paypalMode(env = process.env) {
    const value = String(env.PAYPAL_ENV || env.PAYPAL_ENVIRONMENT || '').trim().toLowerCase();
    return ['live', 'production', 'prod'].includes(value) ? 'live' : 'sandbox';
}

function apiBase(env = process.env) {
    return paypalMode(env) === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

function requireCredentials() {
    const clientId = String(process.env.PAYPAL_CLIENT_ID || '').trim();
    const secret = String(process.env.PAYPAL_SECRET || '').trim();
    if (!clientId || !secret) throw Object.assign(new Error('PayPal API credentials are not configured.'), { status:503 });
    return { clientId, secret };
}

async function accessToken() {
    const { clientId, secret } = requireCredentials();
    const response = await axios.post(`${apiBase()}/v1/oauth2/token`, 'grant_type=client_credentials', {
        auth: { username:clientId, password:secret },
        headers: { 'Content-Type':'application/x-www-form-urlencoded', Accept:'application/json' }, timeout:15000,
    });
    if (!response.data?.access_token) throw new Error('PayPal did not return an access token.');
    return response.data.access_token;
}

async function getSubscription(subscriptionId) {
    if (!/^I-[A-Z0-9]+$/i.test(String(subscriptionId || ''))) throw Object.assign(new Error('Invalid PayPal subscription ID.'), { status:400 });
    const token = await accessToken();
    try {
        const response = await axios.get(`${apiBase()}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
            headers: { Authorization:`Bearer ${token}`, Accept:'application/json' }, timeout:15000, maxRedirects:0,
        });
        return response.data;
    } catch (err) {
        if (err?.response?.status === 404) throw Object.assign(new Error('PayPal subscription was not found.'), { status:404, retryable:false });
        throw paypalError(err, 'Could not read the PayPal subscription');
    }
}

function paypalError(err, fallback) {
    const status = err?.response?.status;
    const detail = err?.response?.data?.details?.[0]?.description || err?.response?.data?.message;
    const wrapped = new Error(detail ? `${fallback}: ${detail}` : fallback);
    wrapped.status = status && status < 500 ? 502 : 503;
    wrapped.providerStatus = status || null;
    wrapped.retryable = !status || status >= 500 || status === 429;
    return wrapped;
}

async function authed(method, path, { data, headers = {}, timeout = 15000 } = {}) {
    const token = await accessToken();
    return axios({
        method, url: `${apiBase()}${path}`, data, timeout, maxRedirects: 0,
        headers: { Authorization:`Bearer ${token}`, Accept:'application/json', 'Content-Type':'application/json', ...headers },
    });
}

/** Billing plan as PayPal sees it right now (status, currency, price, cycles). */
async function getPlan(planId) {
    if (!/^P-[A-Z0-9]+$/i.test(String(planId || ''))) throw Object.assign(new Error('Invalid PayPal plan ID.'), { status:400 });
    try { return (await authed('get', `/v1/billing/plans/${encodeURIComponent(planId)}`)).data; }
    catch (err) { throw paypalError(err, 'Could not read the PayPal plan'); }
}

/**
 * Create a subscription on the server so the plan is chosen here, never in the browser.
 * The request id makes a retried call return the same subscription instead of a second one.
 */
async function createSubscription({ planId, customId, returnUrl, cancelUrl, brandName, requestId }) {
    try {
        const { data } = await authed('post', '/v1/billing/subscriptions', {
            headers: { 'PayPal-Request-Id': requestId, Prefer: 'return=representation' },
            data: {
                plan_id: planId,
                custom_id: customId,
                application_context: {
                    brand_name: String(brandName || 'ICSS Bookings').slice(0, 127),
                    shipping_preference: 'NO_SHIPPING',
                    user_action: 'SUBSCRIBE_NOW',
                    return_url: returnUrl,
                    cancel_url: cancelUrl,
                },
            },
        });
        return data;
    } catch (err) { throw paypalError(err, 'PayPal could not start the subscription'); }
}

/** Cancel future payments. Resolves only when PayPal accepted the cancellation. */
async function cancelSubscription(subscriptionId, reason) {
    if (!/^I-[A-Z0-9]+$/i.test(String(subscriptionId || ''))) throw Object.assign(new Error('Invalid PayPal subscription ID.'), { status:400 });
    try {
        const response = await authed('post', `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
            data: { reason: String(reason || 'Cancelled by the business in ICSS Bookings').slice(0, 127) },
        });
        return response.status === 204 || response.status === 200;
    } catch (err) {
        // Already cancelled or expired counts as done; PayPal answers 422 SUBSCRIPTION_STATUS_INVALID.
        if (err?.response?.status === 422) {
            const current = await getSubscription(subscriptionId);
            if (['CANCELLED', 'EXPIRED'].includes(current.status)) return true;
        }
        throw paypalError(err, 'PayPal did not accept the cancellation');
    }
}

// Cancel a subscription only if it can bill (active, approved or suspended). One that was never
// approved cannot charge anyone and PayPal refuses to cancel it, so it is left alone.
// Returns what happened, for logs and the Platform Console.
async function cancelSubscriptionIfBillable(subscriptionId, reason) {
    if (!/^I-[A-Z0-9]+$/i.test(String(subscriptionId || ''))) return 'no subscription ID';
    const subscription = await getSubscription(subscriptionId).catch(err => { if (err.status === 404) return { status: 'NOT_FOUND' }; throw err; });
    if (!['ACTIVE', 'APPROVED', 'SUSPENDED'].includes(subscription.status)) return `left alone (${subscription.status})`;
    await cancelSubscription(subscriptionId, reason);
    return 'cancelled';
}

/** Completed/refunded transactions on a subscription between two dates. */
async function listSubscriptionTransactions(subscriptionId, startTime, endTime = new Date()) {
    if (!/^I-[A-Z0-9]+$/i.test(String(subscriptionId || ''))) throw Object.assign(new Error('Invalid PayPal subscription ID.'), { status:400 });
    const params = new URLSearchParams({ start_time: new Date(startTime).toISOString(), end_time: new Date(endTime).toISOString() });
    try { return (await authed('get', `/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}/transactions?${params}`)).data?.transactions || []; }
    catch (err) { throw paypalError(err, 'Could not read PayPal transactions'); }
}

/** PayPal's own webhook verification endpoint (used in addition to the local certificate check). */
async function verifyWebhookWithPayPal({ headers, event, webhookId }) {
    try {
        const { data } = await authed('post', '/v1/notifications/verify-webhook-signature', {
            data: {
                auth_algo: headers['paypal-auth-algo'], cert_url: headers['paypal-cert-url'],
                transmission_id: headers['paypal-transmission-id'], transmission_sig: headers['paypal-transmission-sig'],
                transmission_time: headers['paypal-transmission-time'], webhook_id: webhookId, webhook_event: event,
            },
        });
        return data?.verification_status === 'SUCCESS';
    } catch (err) { throw paypalError(err, 'PayPal webhook verification request failed'); }
}

async function verifySignupSubscription({ subscriptionId, signupToken, expectedPlanId }) {
    const subscription = await getSubscription(subscriptionId);
    if (subscription.id !== subscriptionId) throw Object.assign(new Error('PayPal subscription identity mismatch.'), { status:400 });
    if (subscription.custom_id !== signupToken) throw Object.assign(new Error('PayPal subscription is not linked to this signup.'), { status:400 });
    if (subscription.plan_id !== expectedPlanId) throw Object.assign(new Error('PayPal subscription plan does not match checkout.'), { status:400 });
    if (!['ACTIVE','APPROVED'].includes(subscription.status)) throw Object.assign(new Error(`PayPal subscription is not active (${subscription.status || 'unknown'}).`), { status:409 });
    return subscription;
}

module.exports = {
    apiBase, paypalMode, getSubscription, verifySignupSubscription, requireCredentials,
    getPlan, createSubscription, cancelSubscription, cancelSubscriptionIfBillable, listSubscriptionTransactions, verifyWebhookWithPayPal,
};
