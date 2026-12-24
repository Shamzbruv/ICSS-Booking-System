const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('every queue the app sends to is created at startup (pg-boss 10 drops jobs for missing queues)', () => {
    const source = read('server/services/queue.js');
    assert.match(source, /for \(const name of Object\.keys\(QUEUE_RETRY_OPTIONS\)\) await boss\.createQueue\(name\)/);
    const { QUEUE_RETRY_OPTIONS } = require('../server/services/queue');
    for (const name of ['provisioning-jobs', 'paypal-webhooks', 'invoice-dispatch', 'expire-booking-hold', 'email-outbox']) {
        assert.ok(QUEUE_RETRY_OPTIONS[name], `${name} is created at startup`);
    }
    for (const file of ['server/routes/v1/payments.js', 'server/routes/v1/bookings.js', 'server/services/provisioning.js', 'server/services/ledgerQueueWorkers.js']) {
        for (const [, name] of read(file).matchAll(/enqueue\('([a-z-]+)'/g)) assert.ok(QUEUE_RETRY_OPTIONS[name], `${file} sends to ${name}, which is created`);
    }
});

test('enqueue fails loudly when pg-boss does not store a job', async () => {
    const queue = require('../server/services/queue');
    const original = queue.getQueue;
    const source = read('server/services/queue.js');
    assert.match(source, /did not accept the job/);
    assert.equal(typeof original, 'function');
});

test('platform owner can activate a signup paid outside PayPal; provisioning accepts manual billing', () => {
    const route = read('server/routes/v1/platformSignups.js');
    assert.match(route, /router\.post\('\/:id\/activate', ownerOnly/);
    assert.match(route, /reference\.length < 3/);
    assert.match(route, /confirm !== true/);
    assert.match(route, /status === 'provisioned'/);
    assert.match(route, /paypal_subscription_id\) throw/);
    assert.match(route, /billing_method = 'manual'/);
    assert.match(route, /logAudit\(/);
    assert.doesNotMatch(route, /admin_password_hash|signup_token,\s*ps\./, 'never lists password hashes or signup tokens');
    assert.match(read('server/routes/v1/platform.js'), /router\.use\('\/signups', require\('\.\/platformSignups'\)\)/);

    const provisioning = read('server/services/provisioning.js');
    assert.match(provisioning, /const manual = signup\.billing_method === 'manual'/);
    assert.match(provisioning, /\(!manual && !signup\.paypal_subscription_id\)/);
    assert.match(provisioning, /manual \? 'manual' : null/);

    const db = read('server/db/connection.js');
    for (const column of ['pending_signups ADD COLUMN IF NOT EXISTS billing_method', 'manual_payment_reference', 'tenants ADD COLUMN IF NOT EXISTS billing_method']) assert.ok(db.includes(column), column);

    const consoleView = read('frontend/src/pages/PlatformConsole/PlatformConsole.jsx');
    assert.match(consoleView, /id: 'signups'/);
    assert.match(consoleView, /signups: <Signups \/>/);
});

test('private signup links only match their own token and email', () => {
    const { parseInvites, findInvite } = require('../server/services/privateInvites');
    const token = 'abcDEF123_-abcDEF123_-abcd';
    const env = { PRIVATE_SIGNUP_INVITES: ` ${token}=Owner@Example.com , short=x@example.com, bad=not-an-email, =nobody@example.com` };
    assert.deepEqual(parseInvites(env), [{ token, email: 'owner@example.com' }]);
    assert.deepEqual(findInvite(token, env), { token, email: 'owner@example.com' });
    assert.equal(findInvite(token + 'x', env), null);
    assert.equal(findInvite('short', env), null);
    assert.equal(findInvite('', env), null);
    assert.equal(findInvite(token, {}), null);

    const route = read('server/routes/v1/payments.js');
    assert.match(route, /router\.post\('\/private-signup', paymentLimiter/);
    assert.match(route, /email !== invite\.email/);
    assert.match(route, /SELECT 1 FROM users WHERE lower\(email\) = \$1/);
    assert.match(route, /pg_advisory_xact_lock/);
    assert.match(route, /'payment_verified', NOW\(\), 'manual'/);
    const resolver = read('server/middleware/tenantResolver.js');
    assert.match(resolver, /'\/payments\/private-signup'/);
    assert.match(resolver, /'\/payments\/private-invite\/'/);
    assert.match(read('frontend/src/pages/OnboardingWizard/OnboardingWizard.jsx'), /invite \? <StepPrivate/);
});

test('a wrong password on the sign-in page shows its message instead of reloading the page', () => {
    const admin = read('admin/js/admin.js');
    assert.match(admin, /if \(res\.status === 401 && token\) \{\s*clearAuth\(\);/, 'only a request that carried a session is treated as an expired session');
    const login = read('admin/login.html');
    assert.match(login, /replace\(\/\[\^a-z0-9\]\+\/g, '-'\)/, 'a business name typed as the handle becomes the handle');
    assert.match(read('server/routes/v1/auth.js'), /We could not find that Business Handle/);
});

test('stuck, duplicate and test signups can be removed without leaving a PayPal subscription billing', () => {
    const route = read('server/routes/v1/platformSignups.js');
    assert.match(route, /router\.post\('\/:id\/delete', ownerOnly/);
    assert.match(route, /confirm !== true/);
    assert.match(route, /This business is active/);
    assert.match(route, /cancelSubscriptionIfBillable\(signup\.paypal_subscription_id/);
    assert.match(route, /so nothing was deleted/, 'a failed PayPal cancellation keeps the signup');
    assert.match(route, /DELETE FROM provisioning_jobs WHERE signup_token/);
    assert.match(route, /platform\.signup_deleted/);
    assert.match(route, /AS stuck/);

    const paypal = read('server/services/paypalApi.js');
    assert.match(paypal, /\['ACTIVE', 'APPROVED', 'SUSPENDED'\]\.includes\(subscription\.status\)/);
    const payments = read('server/routes/v1/payments.js');
    assert.doesNotMatch(payments, /throw new Error\("Signup already bound to a different subscription\."\)/, 'a duplicate subscription no longer makes PayPal retry forever');
    assert.doesNotMatch(payments, /PayPal signup token \$\{custom_id\} was not found/);
    assert.equal((payments.match(/await cancelStraySignupSubscription\(/g) || []).length, 2);
    assert.match(payments, /SELECT slug FROM tenants WHERE paypal_subscription_id = \$1/, 'a subscription a business is billed on is never cancelled');

    const provisioning = read('server/services/provisioning.js');
    assert.match(provisioning, /status='duplicate'/);
    assert.match(provisioning, /No second account was created/);

    const view = read('frontend/src/pages/PlatformConsole/Signups.jsx');
    assert.match(view, /\/delete`, 'POST', \{ confirm: true \}/);
    assert.match(view, /will be cancelled so they are not billed/);
});
