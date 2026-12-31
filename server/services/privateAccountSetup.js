'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');

const TOKEN = /^[a-f0-9]{64}$/;
const SLUG = /^[a-z0-9-]{2,50}$/;

function findAccountSetup(token, env = process.env, now = Date.now()) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    let setup;
    try { setup = JSON.parse(env.PRIVATE_ACCOUNT_SETUP || 'null'); } catch { return null; }
    if (!setup || !SLUG.test(setup.slug || '') || !TOKEN.test(setup.tokenHash || '')) return null;
    const expiry = Date.parse(setup.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= now) return null;
    const digest = createHash('sha256').update(token).digest();
    if (!timingSafeEqual(digest, Buffer.from(setup.tokenHash, 'hex'))) return null;
    const trialDays = Number(setup.trialDays);
    if (!Number.isInteger(trialDays) || trialDays < 0 || trialDays > 30) return null;
    return {
        slug: setup.slug,
        trialDays,
        invoice: setup.invoice || null
    };
}

function scheduledInvoice(invoice, tenant, trialEndsAt) {
    const next = Date.parse(invoice?.firstIssueDate);
    const trial = Date.parse(trialEndsAt);
    const amount = Number(invoice?.monthlyAmount);
    if (tenant.has_online_subscription || !Number.isFinite(next) || !Number.isFinite(amount) || amount <= 0 ||
        (Number.isFinite(trial) && next < trial) || !['JMD', 'USD'].includes(invoice.currency)) return null;
    return { monthlyAmount: amount, currency: invoice.currency, firstIssueDate: new Date(next).toISOString() };
}

module.exports = { findAccountSetup, scheduledInvoice };
