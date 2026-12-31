const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../server/db/connection');
const { publicAvailability } = require('../server/services/publicAvailability');
const { WHATSAPP_TERMS_VERSION } = require('../server/services/whatsappPreferences');

const tenantId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const serviceId = '33333333-3333-4333-8333-333333333333';
const bookingId = '44444444-4444-4444-8444-444444444444';
const future = new Date(); future.setUTCDate(future.getUTCDate() + 2);
while (future.getUTCDay() === 0) future.setUTCDate(future.getUTCDate() + 1);
const date = future.toISOString().slice(0, 10);
let state;
function reset() {
    state = { blocks: [], conflicts: [], dailyCount: 0, records: [], payments: [], invoices: [], audits: [], syncs: [], notices: [], outbox: [], emailJobs: [], queueFails: false, whatsappEnabled: true, whatsappStopped: false,
        service: { id: serviceId, name: 'Service', active: true, duration_minutes: 60, buffer_time_minutes: 0, price: 5000, currency: 'JMD', payment_mode: 'tenant_default', payment_requirement_type: 'none' } };
}
async function fakeQuery(sql, values = []) {
    if (sql.includes('LEFT JOIN whatsapp_preferences')) return { rows: [{ enabled: state.whatsappEnabled, platform_enabled: true }] };
    if (sql.includes('FROM whatsapp_optouts')) return { rows: state.whatsappStopped ? [{}] : [] };
    if (sql.includes('FROM impersonation_sessions')) return { rows: [{ id: 'session', mode: 'read_only' }] };
    if (sql.includes('INSERT INTO email_outbox')) {
        let row = state.outbox.find(email => email.dedupe_key === values[1]);
        if (!row) {
            row = { id: 'review-email', message_type: values[0], dedupe_key: values[1], recipient: values[2], payload: JSON.parse(values[3]), status: 'pending' };
            state.outbox.push(row);
        }
        return { rows: [row] };
    }
    if (sql.includes('UPDATE email_outbox')) {
        state.outbox.find(email => email.id === values[0]).status = 'failed';
        return { rows: [] };
    }
    if (sql.includes('FROM booking_invoices')) return { rows: state.invoices.filter(i => i.booking_id === values[0] && i.tenant_id === values[1]) };
    if (sql.includes('INSERT INTO booking_invoices')) { const invoice = { id: '1', tenant_id: values[0], booking_id: values[1], snapshot: JSON.parse(values[2]), created_at: new Date() }; state.invoices.push(invoice); return { rows: [invoice] }; }
    if (sql.includes('FROM booking_intake_forms')) return { rows: state.intakeForm?.enabled ? [{ definition:state.intakeForm }] : [] };
    if (sql.includes('INSERT INTO booking_intake_submissions')) { state.intakeSubmission = { booking_id:values[0],tenant_id:values[1],submission:JSON.parse(values[2]) }; return { rows:[] }; }
    if (sql.includes('FROM booking_intake_submissions')) return { rows: state.intakeSubmission?.tenant_id === values[0] && state.intakeSubmission?.booking_id === values[1] ? [state.intakeSubmission] : [] };
    if (sql.includes('FROM services')) return { rows: values[0] === serviceId ? [state.service] : [] };
    if (sql.includes('FROM unavailable_slots')) return { rows: state.blocks };
    if (sql.includes('FROM tenants')) return { rows: [{ id: tenantId }] };
    if (sql.includes('make_timestamptz')) return { rows: [{ st: `${date}T14:00:00Z`, et: `${date}T15:00:00Z` }] };
    if (sql.includes('COUNT(*)')) return { rows: [{ count: state.dailyCount }] };
    if (sql.includes('FROM bookings') && sql.includes('WHERE id = $1')) return { rows: state.records.filter(b => b.id === values[0] && b.tenant_id === values[1]) };
    if (sql.includes('FROM bookings')) return { rows: state.conflicts };
    if (sql.includes('UPDATE booking_payments')) {
        const target = sql.includes("status = 'failed'") ? 'failed' : sql.includes("status = 'paid'") ? 'paid' : values[0];
        for (const payment of state.payments) if (!sql.includes("status = 'pending'") || payment.status === 'pending') payment.status = target;
        return { rows: [] };
    }
    if (sql.includes('UPDATE bookings')) {
        const fixed = sql.includes("status = 'cancelled'");
        const booking = state.records.find(b => b.id === values[fixed ? 0 : 1]);
        booking.status = fixed ? 'cancelled' : values[0];
        return { rows: [{ ...booking }] };
    }
    if (sql.includes('INSERT INTO bookings')) {
        const booking = { id: bookingId, tenant_id: values[0], name: values[2], email: values[3], phone: values[4], booking_date: values[5], booking_time: values[6], status: values[11], payment_mode: values[12], whatsapp_opt_in: values[18], whatsapp_status: values[19], booking_source: values[21], created_by_user_id: values[22], terms_acceptance_method: values[23], whatsapp_terms_version: values[24], after_hours_fee: values[15], start_time: values[7], end_time: values[8], service_price: values[16], service_currency: values[17], party_size: values[25], pricing_note: values[26] };
        state.records.push(booking); return { rows: [booking] };
    }
    if (sql.includes('INSERT INTO booking_payments')) { state.payments.push({ provider: values[2], amount: values[4], currency: values[5], status: 'pending' }); return { rows: [{ id: 'payment' }] }; }
    if (sql.includes('SET external_reference')) return { rows: [] };
    if (sql.includes('INSERT INTO audit_log')) { state.audits.push(values); return { rows: [] }; }
    throw new Error(`Unexpected query: ${sql}`);
}
db.query = fakeQuery;
db.transaction = async callback => callback({ query: fakeQuery });
function stub(modulePath, exports) { const id = require.resolve(modulePath); require.cache[id] = { id, filename: id, loaded: true, exports }; }
stub('../server/services/email', { sendBookingCancellationEmail: async () => { state.notices.push('cancelled'); }, sendBookingPendingReviewEmail: async () => {} });
stub('../server/services/queue', { enqueue: async (name, data) => {
    if (state.queueFails) throw new Error('Queue unavailable');
    state.emailJobs.push({ name, data });
    return 'job-id';
} });
stub('../server/services/bookingNotifications', { sendBookingConfirmationNotifications: async () => { state.notices.push('confirmed'); } });
stub('../server/services/calendarSync', { syncBookingWithExternal: async (tenant, booking) => { state.syncs.push(booking.status); } });
const { signToken } = require('../server/middleware/auth');
const app = express(); app.use(express.json());
app.use((req, res, next) => { req.tenant = { id: tenantId, slug: 'mine', branding: { timezone: 'America/Jamaica' }, default_payment_mode: 'none', manual_payment_enabled: true, business_hours: state.hours, ...state.tenantExtra }; next(); });
app.use('/bookings', require('../server/routes/v1/bookings'));
app.use('/availability', require('../server/routes/v1/availability'));
app.use('/intake', require('../server/routes/v1/bookingIntake'));
let server, base;
test.before(async () => { server = http.createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(reset);
const payload = () => ({ name: 'Phone customer', phone: '+18765550123', service_id: serviceId, date, time: '10:00', verbal_consent: true, terms_accepted: true, payment_handling: 'normal' });
const token = (claims = {}) => signToken({ id: userId, tenant_id: tenantId, role: 'staff', ...claims });
async function post(body, auth = token(), url = '/bookings/assisted') {
    const response = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() };
}

test('staff can record a phone booking without inventing a customer email, with attribution and verbal consent', async () => {
    const result = await post(payload());
    assert.equal(result.status, 201);
    assert.equal(result.data.booking.status, 'confirmed');
    assert.equal(result.data.booking.email, '');
    assert.equal(result.data.booking.booking_source, 'phone');
    assert.equal(result.data.booking.created_by_user_id, userId);
    assert.equal(result.data.booking.terms_acceptance_method, 'verbal');
    assert.equal(state.audits.length, 1);
    assert.equal(state.invoices.length, 1);
    assert.equal(state.invoices[0].snapshot.service, 'Service');
});

test('assisted booking rejects anonymous, customer, foreign-tenant and read-only callers', async () => {
    assert.equal((await post(payload(), null)).status, 401);
    assert.equal((await post(payload(), token({ role: 'customer' }))).status, 403);
    assert.equal((await post(payload(), token({ tenant_id: serviceId }))).status, 403);
    assert.equal((await post(payload(), token({ impersonation_session_id: 'session' }))).status, 403);
    assert.equal(state.records.length, 0);
});

test('caller consent is required and public callers cannot activate staff-only behavior', async () => {
    assert.equal((await post({ ...payload(), verbal_consent: false })).status, 400);
    const result = await post({ ...payload(), email: 'client@example.com', assistedBooking: true, terms_accepted: false }, null, '/bookings');
    assert.equal(result.status, 400);
    assert.match(result.data.error, /accept the ICSS Bookings Terms/);
    assert.equal(state.records.length, 0);
});

test('public and assisted bookings reject missing or non-boolean platform terms acceptance', async () => {
    for (const assisted of [false, true]) {
        for (const consent of [undefined, false, null, 'true', 1]) {
            const result = await post({ ...payload(), email: 'client@example.com', terms_accepted: consent },
                assisted ? token() : null, assisted ? '/bookings/assisted' : '/bookings');
            assert.equal(result.status, 400);
            assert.match(result.data.error, /ICSS Bookings Terms/);
        }
    }
    assert.equal(state.records.length, 0);
    const accepted = await post({ ...payload(), email: 'client@example.com' }, null, '/bookings');
    assert.equal(accepted.status, 201);
    assert.equal(accepted.data.booking.terms_acceptance_method, 'online');
});

test('booking API records an explicit WhatsApp choice and reports unavailable or opted-out delivery truthfully', async () => {
    const body = { ...payload(), email: 'client@example.com' };
    const consent = { whatsapp_opt_in: true, whatsapp_terms_version: WHATSAPP_TERMS_VERSION };
    const emailOnly = await post({ ...body, whatsapp_terms_version: WHATSAPP_TERMS_VERSION }, null, '/bookings');
    assert.equal(emailOnly.data.booking.whatsapp_opt_in, false);
    assert.equal(emailOnly.data.booking.whatsapp_status, 'not_requested');
    assert.equal(emailOnly.data.booking.whatsapp_terms_version, null);
    const optedIn = await post({ ...body, ...consent }, null, '/bookings');
    assert.equal(optedIn.status, 201);
    assert.equal(optedIn.data.booking.whatsapp_opt_in, true);
    assert.equal(optedIn.data.booking.whatsapp_status, 'pending');
    assert.equal(optedIn.data.booking.whatsapp_terms_version, WHATSAPP_TERMS_VERSION);
    state.whatsappStopped = true;
    const stopped = await post({ ...body, ...consent }, null, '/bookings');
    assert.equal(stopped.data.booking.whatsapp_opt_in, false);
    assert.equal(stopped.data.booking.whatsapp_status, 'unavailable');
    state.whatsappEnabled = false;
    const disabled = await post({ ...body, ...consent }, null, '/bookings');
    assert.equal(disabled.data.booking.whatsapp_status, 'unavailable');
    assert.equal(state.notices.filter(notice => notice === 'confirmed').length, 4);
});

test('public and phone bookings require the current WhatsApp terms for a WhatsApp opt-in', async () => {
    const body = { ...payload(), email: 'client@example.com', whatsapp_opt_in: true };
    for (const version of [undefined, '2026-01-01']) {
        const stale = { ...body, whatsapp_terms_version: version };
        for (const result of [await post(stale), await post(stale, null, '/bookings')]) {
            assert.equal(result.status, 400);
            assert.match(result.data.error, /current WhatsApp Messaging Terms/);
        }
    }
    assert.equal(state.records.length, 0);
    const phone = await post({ ...body, whatsapp_terms_version: WHATSAPP_TERMS_VERSION });
    assert.equal(phone.status, 201);
    assert.equal(phone.data.booking.terms_acceptance_method, 'verbal');
    assert.equal(phone.data.booking.whatsapp_terms_version, WHATSAPP_TERMS_VERSION);
});

test('offline required payment remains pending, and normal transfers still require a receipt', async () => {
    state.service.payment_requirement_type = 'full';
    const result = await post({ ...payload(), payment_handling: 'in_person' });
    assert.equal(result.status, 201);
    assert.equal(result.data.booking.status, 'pending_payment');
    assert.equal(result.data.booking.payment_mode, 'in_person');
    assert.deepEqual(state.payments, [{ provider: 'in_person', amount: 5000, currency: 'JMD', status: 'pending' }]);
    assert.equal(result.data.amountDue, 5000);
    state.service.payment_mode = 'manual';
    const normal = await post(payload());
    assert.equal(normal.status, 400);
    assert.match(normal.data.error, /receipt/);
    assert.equal(state.payments.length, 1);
});

test('day blocks, overlapping slot blocks, booking conflicts and daily capacity cannot be bypassed', async () => {
    state.blocks = [{ block_type: 'day', reason: 'Closed for maintenance' }];
    let result = await post(payload()); assert.equal(result.status, 400); assert.match(result.data.error, /maintenance/);
    state.blocks = [{ block_type: 'slot', block_time: '10:30', reason: 'Team meeting' }];
    result = await post(payload()); assert.equal(result.status, 400); assert.match(result.data.error, /Team meeting/);
    state.blocks = []; state.conflicts = [{ id: bookingId }];
    assert.equal((await post(payload())).status, 409);
    state.conflicts = []; state.dailyCount = 14;
    assert.equal((await post(payload())).status, 409);
    assert.equal(state.records.length, 0);
});

test('availability returns customer-facing day and overlapping slot reasons without booking identities', async () => {
    state.blocks = [{ block_type: 'day', reason: 'Public holiday closure' }];
    let response = await fetch(`${base}/availability?date=${date}&service_id=${serviceId}`);
    let data = await response.json();
    assert.equal(data.message, 'Public holiday closure');
    assert.ok(data.slots.every(slot => !slot.available && slot.message === 'Public holiday closure'));
    state.hours = Object.fromEntries(['monday','tuesday','wednesday','thursday','friday','saturday','sunday'].map(day => [day, { active: false }]));
    response = await fetch(`${base}/availability?date=${date}&service_id=${serviceId}`); data = await response.json();
    assert.equal(data.message, 'Public holiday closure', 'explicit block reasons must take precedence over weekly closed days');
    state.hours = null;
    state.blocks = [{ block_type: 'slot', block_time: '10:30', reason: 'Staff training' }];
    response = await fetch(`${base}/availability?date=${date}&service_id=${serviceId}`); data = await response.json();
    assert.equal(data.slots.find(slot => slot.time === '10:00').message, 'Staff training');
    assert.equal(data.slots.find(slot => slot.time === '11:00').available, true);
    assert.equal(JSON.stringify(data).includes('Phone customer'), false);
    assert.equal(publicAvailability({ slots: [{ time: '09:00', available: false, reason: 'BOOKED' }] }).slots[0].message, 'Already booked.');
});


async function patchStatus(status, auth = token()) {
    const response = await fetch(`${base}/bookings/${bookingId}/status`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` }, body: JSON.stringify({ status }) });
    return { status: response.status, data: await response.json() };
}
function existingBooking(paymentMode = 'in_person', status = 'pending_payment') {
    state.records = [{ id: bookingId, tenant_id: tenantId, status, payment_mode: paymentMode }];
    state.payments = [{ status: 'pending' }, { status: 'paid' }];
}
test('cancellation and rejection settle pending payments while preserving paid records', async () => {
    for (const mode of ['in_person', 'manual', 'paypal']) {
        for (const action of ['cancel', 'cancelled', 'rejected']) {
            reset(); existingBooking(mode, mode === 'manual' ? 'pending_manual_confirmation' : 'pending_payment');
            const result = action === 'cancel' ? await post({}, token(), `/bookings/${bookingId}/cancel`) : await patchStatus(action);
            assert.equal(result.status, 200, `${mode} ${action}`);
            assert.deepEqual(state.payments.map(p => p.status), ['failed', 'paid']);
            assert.deepEqual(state.syncs, [action === 'cancel' ? 'cancelled' : action]);
        }
    }
});
test('status changes cannot revive cancelled or rejected reservations, or complete unpaid bookings', async () => {
    for (const status of ['cancelled', 'rejected']) {
        existingBooking('in_person', status);
        assert.equal((await patchStatus('confirmed')).status, 409);
        assert.equal(state.records[0].status, status);
    }
    existingBooking();
    assert.equal((await patchStatus('completed')).status, 409);
    assert.equal((await patchStatus('no_show')).status, 409);
});
test('repeated status requests do not resend confirmation or cancellation notifications', async () => {
    existingBooking('none', 'confirmed');
    assert.equal((await patchStatus('confirmed')).status, 200);
    assert.equal(state.notices.length, 0);
    assert.equal(state.syncs.length, 0);
});
test('marking a booking completed saves and queues one review email to the booking address', async () => {
    existingBooking('none', 'confirmed');
    state.records[0].email = 'client@example.test';
    const completion = await patchStatus('completed');
    assert.equal(completion.status, 200);
    assert.equal(completion.data.review_email_status, 'pending');
    assert.equal((await patchStatus('completed')).status, 200);
    assert.deepEqual(state.outbox, [{
        id: 'review-email', message_type: 'booking_completed', dedupe_key: `booking_completed:${bookingId}`,
        recipient: 'client@example.test', payload: { bookingId, tenantId }, status: 'pending'
    }]);
    assert.deepEqual(state.emailJobs, [{ name: 'email-outbox', data: { outboxId: 'review-email' } }]);
});
test('already completed bookings can queue a review email, with tenant and booking status checks', async () => {
    existingBooking('none', 'confirmed');
    const url = `/bookings/${bookingId}/review-email`;
    assert.equal((await post({}, token(), url)).status, 409);
    state.records[0].status = 'completed';
    state.records[0].email = '';
    assert.equal((await post({}, token({ tenant_id: serviceId }), url)).status, 403);
    assert.equal((await post({}, token(), url)).status, 422);
    state.records[0].email = 'client@example.test';
    assert.equal((await post({}, token(), url)).data.review_email_status, 'pending');
    state.outbox[0].status = 'sent';
    assert.equal((await post({}, token(), url)).data.review_email_status, 'sent');
    assert.equal(state.emailJobs.length, 1);
});
test('queue failure preserves completion and lets staff retry the saved review email', async () => {
    existingBooking('none', 'confirmed');
    state.records[0].email = 'client@example.test';
    state.queueFails = true;
    const result = await patchStatus('completed');
    assert.equal(result.status, 200);
    assert.equal(result.data.review_email_status, 'failed');
    assert.equal(state.records[0].status, 'completed');
    assert.equal(state.outbox[0].status, 'failed');
    state.queueFails = false;
    assert.equal((await post({}, token(), `/bookings/${bookingId}/review-email`)).data.review_email_status, 'pending');
    assert.equal(state.outbox.length, 1);
    assert.equal(state.emailJobs.length, 1);
});
test('cancellation rejects foreign tenants and missing bookings without payment changes', async () => {
    existingBooking();
    assert.equal((await post({}, token({ tenant_id: serviceId }), `/bookings/${bookingId}/cancel`)).status, 403);
    assert.equal((await post({}, token(), `/bookings/${serviceId}/cancel`)).status, 404);
    assert.deepEqual(state.payments.map(p => p.status), ['pending', 'paid']);
});

test('after-hours payment approvals settle pending payments without rewriting historical outcomes', async () => {
    for (const mode of ['in_person', 'paypal', 'manual']) {
        reset(); existingBooking(mode, 'pending_after_hours_confirmation');
        state.payments.push({ status: 'failed' });
        assert.equal((await patchStatus('confirmed')).status, 200);
        assert.deepEqual(state.payments.map(p => p.status), ['paid', 'paid', 'failed']);
        assert.equal(state.records[0].status, 'confirmed');
        assert.deepEqual(state.syncs, ['confirmed']);
    }
});

test('public booking requires current intake, records answers privately, and staff-only history reads them', async () => {
    const { normalizeDefinition } = require('../server/services/bookingIntake');
    const questionId = '55555555-5555-4555-8555-555555555555';
    state.intakeForm = normalizeDefinition({ title:'Repair details',enabled:true,fields:[{id:questionId,label:'What broke?',type:'short',required:true}] });
    const body = {...payload(),email:'intake@example.test'};
    assert.equal((await post(body,null,'/bookings')).status,409);
    assert.equal((await post({...body,intake:{version:state.intakeForm.version,answers:{}}},null,'/bookings')).status,400);
    assert.equal(state.records.length,0);
    const accepted = await post({...body,intake:{version:state.intakeForm.version,answers:{[questionId]:'Damaged door'}}},null,'/bookings');
    assert.equal(accepted.status,201);
    assert.equal(JSON.stringify(accepted.data).includes('Damaged door'),false);
    assert.equal(state.intakeSubmission.submission.answers[0].value,'Damaged door');
    const url = base + '/intake/submissions/' + bookingId;
    assert.equal((await fetch(url)).status,401);
    for (const claims of [{role:'customer'},{tenant_id:serviceId}]) {
        assert.equal((await fetch(url,{headers:{Authorization:'Bearer '+token(claims)}})).status,403);
    }
    const result = await fetch(url,{headers:{Authorization:'Bearer '+token()}});
    assert.equal(result.status,200);
    assert.equal((await result.json()).intake.submission.answers[0].value,'Damaged door');
    assert.equal((await post(payload())).status,201,'phone booking may defer intake');
});

const airportRules = { type: 'party', unit: 'passengers', min: 1, max: 10, tiers: [
    { from: 1, to: 3, price: 25, per: 'person' },
    { from: 4, to: 6, price: 20, per: 'person' },
    { from: 7, to: 10, price: 150, per: 'group' }
] };

test('group pricing: the server works out the price from the party size and ignores any price the page sends', async () => {
    state.service = { ...state.service, currency: 'USD', price: 25, pricing_rules: airportRules, payment_requirement_type: 'full' };
    const four = await post({ ...payload(), party_size: 4, payment_handling: 'in_person', price: 1, service_price: 1 });
    assert.equal(four.status, 201);
    assert.equal(four.data.amountDue, 80);
    assert.equal(four.data.currency, 'USD');
    assert.equal(four.data.pricingNote, '4 passengers × US$20');
    assert.equal(state.records[0].service_price, 80);
    assert.equal(state.records[0].service_currency, 'USD');
    assert.equal(state.records[0].party_size, 4);
    assert.deepEqual(state.payments.map(p => [p.amount, p.currency]), [[80, 'USD']]);
    assert.equal(state.invoices[0].snapshot.servicePrice, 80);
    assert.match(state.invoices[0].snapshot.service, /4 passengers × US\$20/);
    assert.equal(state.invoices[0].snapshot.currency, 'USD');

    reset(); state.service = { ...state.service, currency: 'USD', pricing_rules: airportRules, payment_requirement_type: 'deposit', deposit_type: 'percentage', deposit_amount: 50 };
    const eight = await post({ ...payload(), party_size: 8, payment_handling: 'in_person' });
    assert.equal(eight.status, 201);
    assert.equal(eight.data.amountDue, 75, 'half of the US$150 group rate');
    assert.equal(state.records[0].service_price, 150);
});

test('group pricing: a missing or out-of-range party size is refused before anything is saved', async () => {
    state.service = { ...state.service, currency: 'USD', pricing_rules: airportRules };
    for (const party_size of [undefined, 0, 11, 2.5, 'four']) {
        const result = await post({ ...payload(), party_size });
        assert.equal(result.status, 400, String(party_size));
        assert.match(result.data.error, /between 1 and 10 passengers/);
    }
    assert.equal(state.records.length, 0);
    const plain = await post({ ...payload(), party_size: 99 });
    assert.equal(plain.status, 400);
    state.service = { ...state.service, pricing_rules: null };
    const flat = await post({ ...payload(), party_size: 99 });
    assert.equal(flat.status, 201, 'party size is ignored when the service is not priced by people');
    assert.equal(state.records[0].party_size, null);
});

test('a US$ service sent to a J$ payment link is converted, never charged as the same number in J$', async () => {
    const previous = process.env.PAYPAL_JMD_PER_USD;
    process.env.PAYPAL_JMD_PER_USD = '157';
    try {
        state.tenantExtra = { payment_settings: { gateways: { fygaro: { enabled: true, link: 'https://fygaro.com/en/pb/abc', amountParam: 'amount', referenceParam: 'client_note', currency: 'JMD' } } } };
        state.service = { ...state.service, currency: 'USD', price: 50, payment_mode: 'fygaro', payment_requirement_type: 'full' };
        const result = await post({ ...payload(), email: 'client@example.com' }, null, '/bookings');
        assert.equal(result.status, 201);
        const url = new URL(result.data.checkoutUrl);
        assert.equal(url.searchParams.get('amount'), '7850.00');
        assert.equal(result.data.paymentGateway.amount, 50);
        assert.equal(result.data.paymentGateway.currency, 'USD');
        assert.equal(result.data.paymentGateway.chargeAmount, 7850);
        assert.equal(result.data.paymentGateway.chargeCurrency, 'JMD');
        assert.match(result.data.paymentGateway.chargeNote, /US\$50 is charged as J\$7,850/);

        reset();
        state.tenantExtra = { payment_settings: { gateways: { fygaro: { enabled: true, link: 'https://fygaro.com/en/pb/abc', amountParam: 'amount', referenceParam: 'client_note', currency: 'USD' } } } };
        state.service = { ...state.service, currency: 'USD', price: 50, payment_mode: 'fygaro', payment_requirement_type: 'full' };
        const usdLink = await post({ ...payload(), email: 'client@example.com' }, null, '/bookings');
        assert.equal(new URL(usdLink.data.checkoutUrl).searchParams.get('amount'), '50.00');
        assert.equal(usdLink.data.paymentGateway.chargeCurrency, undefined);
    } finally {
        if (previous === undefined) delete process.env.PAYPAL_JMD_PER_USD; else process.env.PAYPAL_JMD_PER_USD = previous;
        state.tenantExtra = undefined;
    }
});

test('the after-hours fee can be set in J$ or US$ and is stored in the service currency', async () => {
    const previous = process.env.PAYPAL_JMD_PER_USD;
    process.env.PAYPAL_JMD_PER_USD = '160';
    const closed = () => Object.fromEntries(['monday','tuesday','wednesday','thursday','friday','saturday','sunday'].map(day => [day, { active: false }]));
    const book = async (feeCurrency, serviceCurrency, fee) => {
        reset(); state.hours = closed();
        state.tenantExtra = { after_hours_requests_enabled: true, after_hours_fee: fee, after_hours_fee_currency: feeCurrency };
        state.service = { ...state.service, currency: serviceCurrency, price: serviceCurrency === 'USD' ? 50 : 8000 };
        const result = await post({ ...payload(), email: 'client@example.com', after_hours_request: true }, null, '/bookings');
        assert.equal(result.status, 201, JSON.stringify(result.data));
        assert.equal(state.records[0].status, 'pending_after_hours_confirmation');
        return [state.records[0].after_hours_fee, state.records[0].service_currency];
    };
    try {
        assert.deepEqual(await book('JMD', 'JMD', 2000), [2000, 'JMD']);
        assert.deepEqual(await book('JMD', 'USD', 2000), [12.5, 'USD']);
        assert.deepEqual(await book('USD', 'USD', 15), [15, 'USD']);
        assert.deepEqual(await book('USD', 'JMD', 15), [2400, 'JMD']);
        assert.deepEqual(await book(null, 'USD', 1600), [10, 'USD'], 'businesses that never chose a currency keep J$');
    } finally {
        if (previous === undefined) delete process.env.PAYPAL_JMD_PER_USD; else process.env.PAYPAL_JMD_PER_USD = previous;
        state.tenantExtra = undefined; state.hours = null;
    }
});

test('customers choose among the methods the business offers; anything else is refused', async () => {
    const previous = process.env.PAYPAL_JMD_PER_USD;
    process.env.PAYPAL_JMD_PER_USD = '160';
    const gateways = {
        fygaro: { enabled: true, link: 'https://fygaro.com/en/pb/abc', amountParam: 'amount', referenceParam: 'client_note', currency: 'JMD' },
        zelle: { enabled: true, handle: 'pay@business.com', accountName: 'Business Ltd' },
        cashapp: { enabled: false, handle: '$Business' }
    };
    try {
        state.tenantExtra = { default_payment_mode: 'fygaro', payment_settings: { gateways, checkout_methods: ['fygaro', 'zelle', 'cashapp'] } };
        state.service = { ...state.service, price: 16000, payment_requirement_type: 'full' };
        const customer = { ...payload(), email: 'client@example.com' };

        // No pick: the business's first method (a J$ Fygaro link).
        const first = await post(customer, null, '/bookings');
        assert.equal(first.status, 201);
        assert.equal(first.data.booking.payment_mode, 'fygaro');
        assert.equal(new URL(first.data.checkoutUrl).searchParams.get('amount'), '16000.00');

        // Zelle moves US$ only, so J$16,000 is asked for as US$100 and needs the confirmation screenshot.
        const noProof = await post({ ...customer, payment_method: 'zelle' }, null, '/bookings');
        assert.equal(noProof.status, 400);
        assert.match(noProof.data.error, /receipt|screenshot|confirmation/i);
        const zelle = await post({ ...customer, payment_method: 'zelle', receipt_image: 'data:image/png;base64,AAAA' }, null, '/bookings');
        assert.equal(zelle.status, 201);
        assert.equal(zelle.data.booking.payment_mode, 'zelle');
        assert.equal(zelle.data.booking.status, 'pending_manual_confirmation');
        assert.equal(zelle.data.paymentGateway.chargeAmount, 100);
        assert.equal(zelle.data.paymentGateway.chargeCurrency, 'USD');

        // Switched off, never offered, or made up: refused before anything is saved.
        const saved = state.records.length;
        for (const method of ['cashapp', 'venmo', 'none', 'bogus']) {
            const refused = await post({ ...customer, payment_method: method, receipt_image: 'data:image/png;base64,AAAA' }, null, '/bookings');
            assert.equal(refused.status, 400, method);
            assert.match(refused.data.error, /not available/);
        }
        assert.equal(state.records.length, saved);

        // A service locked to one method offers only that method.
        state.service.payment_mode = 'fygaro';
        const locked = await post({ ...customer, payment_method: 'zelle', receipt_image: 'data:image/png;base64,AAAA' }, null, '/bookings');
        assert.equal(locked.status, 400);
    } finally {
        if (previous === undefined) delete process.env.PAYPAL_JMD_PER_USD; else process.env.PAYPAL_JMD_PER_USD = previous;
        state.tenantExtra = undefined;
    }
});

test('pay on site: confirmed straight away, collected when completed, unpaid on a no-show', async () => {
    state.tenantExtra = { default_payment_mode: 'zelle', payment_settings: {
        gateways: { zelle: { enabled: true, handle: 'pay@business.com' }, on_site: { enabled: true, instructions: 'Cash or card at the desk.' } },
        checkout_methods: ['zelle', 'on_site']
    } };
    try {
        state.service = { ...state.service, price: 8000, payment_requirement_type: 'full' };
        const customer = { ...payload(), email: 'client@example.com' };
        const booked = await post({ ...customer, payment_method: 'on_site' }, null, '/bookings');
        assert.equal(booked.status, 201);
        assert.equal(booked.data.booking.status, 'confirmed');
        assert.equal(booked.data.booking.payment_mode, 'on_site');
        assert.equal(booked.data.checkoutUrl, null);
        assert.deepEqual(state.payments, [{ provider: 'on_site', amount: 8000, currency: 'JMD', status: 'pending' }]);
        assert.equal(booked.data.paymentGateway.kind, 'offline');
        assert.equal(booked.data.paymentGateway.instructions, 'Cash or card at the desk.');

        // Switched off: no longer offered, so it is refused.
        state.tenantExtra.payment_settings.gateways.on_site.enabled = false;
        const off = await post({ ...customer, payment_method: 'on_site' }, null, '/bookings');
        assert.equal(off.status, 400);
    } finally {
        state.tenantExtra = undefined;
    }

    existingBooking('on_site', 'confirmed');
    assert.equal((await patchStatus('completed')).status, 200);
    assert.deepEqual(state.payments.map((p) => p.status), ['paid', 'paid']);
    assert.ok(state.audits.some((values) => values.includes('on_site_payment_collected')));

    existingBooking('on_site', 'confirmed');
    assert.equal((await patchStatus('no_show')).status, 200);
    assert.deepEqual(state.payments.map((p) => p.status), ['failed', 'paid']);
});


test('Empress web quote requests reach the tenant before any confirmation or invoice', async () => {
    const { EMPRESS_SITE, QUOTE_PRICING_NOTE } = require('../server/services/customSites');
    state.tenantExtra = { custom_site_key: EMPRESS_SITE };
    Object.assign(state.service, { name: 'General Cleaning', price: 0 });
    const result = await post({ ...payload(), email: 'client@example.com' }, null, '/bookings');
    assert.equal(result.status, 201);
    assert.equal(result.data.booking.status, 'pending_quote_confirmation');
    assert.equal(result.data.booking.pricing_note, QUOTE_PRICING_NOTE);
    assert.equal(state.payments.length, 0);
    assert.equal(state.invoices.length, 0);
    assert.deepEqual(state.notices, []);
    assert.deepEqual(state.syncs, []);
    state.conflicts = [{ id: 'overlap' }];
    const conflict = await patchStatus('confirmed');
    assert.equal(conflict.status, 409);
    assert.equal(state.records[0].status, 'pending_quote_confirmation');
    state.conflicts = [];
    const approved = await patchStatus('confirmed');
    assert.equal(approved.status, 200);
    assert.equal(state.records[0].status, 'confirmed');
    assert.deepEqual(state.notices, ['confirmed']);
});
