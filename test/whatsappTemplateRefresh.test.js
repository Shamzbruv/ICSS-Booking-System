const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const drafts = require('../frontend/src/pages/PlatformConsole/whatsappTemplateDrafts.json');

const account = 'AC' + '1'.repeat(32);
const sender = '+16676604341';
const contentUrl = 'https://content.twilio.com/v1/Content';
const content = [];
const approvals = new Map();
let submissions = 0;

const axiosPath = require.resolve('axios');
require.cache[axiosPath] = { id: axiosPath, filename: axiosPath, loaded: true, exports: async ({ method, url, data, auth }) => {
    assert.deepEqual(auth, { username: account, password: 'test-token' });
    if (url.startsWith('https://messaging.twilio.com/')) {
        return { data: { senders: [{ sid: 'XE' + '2'.repeat(32), sender_id: `whatsapp:${sender}`, status: 'ONLINE' }] } };
    }
    if (url === `${contentUrl}?PageSize=100`) return { data: { contents: content, meta: {} } };
    if (url === contentUrl && method === 'post') {
        const sid = 'HX' + String(content.length + 10).padStart(32, '0');
        content.push({ sid, account_sid: account, ...data });
        return { data: { sid } };
    }
    const [, sid, submit] = url.match(/\/(HX[\da-f]{32})\/ApprovalRequests(\/whatsapp)?$/);
    if (submit) {
        assert.equal(method, 'post');
        assert.equal(data.category, 'UTILITY');
        assert.equal(data.name, content.find(item => item.sid === sid).friendly_name);
        assert.ok(!approvals.has(sid));
        approvals.set(sid, { status: 'pending', category: 'UTILITY' });
        submissions++;
    }
    if (!approvals.has(sid)) {
        throw Object.assign(new Error('Approval request not found'), { response: { status: 404, data: { code: 20404 } } });
    }
    return { data: { whatsapp: approvals.get(sid) } };
} };

const { runTemplateRefresh, formatRefreshedVariables } = require('../server/services/whatsappTemplateRefresh');

test('publishes booking layouts without replacing live templates before Utility approval', async () => {
    const db = new PGlite();
    try {
        content.push({
            sid: 'HX' + '1'.repeat(32), account_sid: account, friendly_name: 'icss_confirmation_v3',
            types: { 'twilio/text': { body: drafts.confirmation.body } }
        });
        await db.exec('CREATE TABLE whatsapp_settings (id integer PRIMARY KEY, config jsonb, updated_at timestamptz)');
        const templates = Object.fromEntries(Object.keys(drafts).map(type => [type, 'HX' + 'a'.repeat(32)]));
        await db.query('INSERT INTO whatsapp_settings VALUES (1, $1, NOW())', [JSON.stringify({ sid: account, from: sender, token: 'test-token', templates })]);
        const reload = async () => (await db.query('SELECT config FROM whatsapp_settings')).rows[0].config;
        const refresh = () => db.transaction(tx => runTemplateRefresh(tx, config => config));

        await refresh();
        const pending = await reload();
        assert.equal(content.length, 9);
        assert.equal(submissions, 9);
        assert.deepEqual(pending.templates, templates);
        const confirmation = pending.template_refresh.entries.confirmation.sid;
        const reminder = pending.template_refresh.entries.client_reminder.sid;
        const rescheduled = pending.template_refresh.entries.client_rescheduled.sid;
        approvals.set(confirmation, { status: 'approved', category: 'UTILITY' });
        approvals.set(reminder, { status: 'approved', category: 'MARKETING' });
        approvals.set(rescheduled, { status: 'approved', category: 'UTILITY' });
        const manualId = 'HX' + 'b'.repeat(32);
        await db.query("UPDATE whatsapp_settings SET config=jsonb_set(config,'{templates,client_rescheduled}',to_jsonb($1::text))", [manualId]);
        await refresh();
        const promoted = await reload();
        assert.equal(promoted.templates.confirmation, confirmation);
        assert.equal(promoted.templates.client_reminder, templates.client_reminder);
        assert.equal(promoted.templates.client_rescheduled, manualId);
        assert.equal(promoted.template_refresh.entries.client_reminder.status, 'rejected');
        assert.equal(promoted.template_refresh.entries.client_rescheduled.status, 'overridden');
        assert.equal(await refresh(), null);
        assert.equal(content.length, 9);
        assert.equal(submissions, 9);
    } finally {
        await db.close();
    }
});

test('formats schedule fields and uses the short booking reference shown by ICSS Bookings', () => {
    const values = { 1: 'Jordan', 2: 'Harbour\nStudio', 3: 'Consultation', 4: '2027-02-16', 5: '13:05 (Jamaica time)', 6: '7a30c192-01ab-4fed-8abc-2fb23adfe620' };
    assert.deepEqual(formatRefreshedVariables('confirmation', values), {
        ...values, 2: 'Harbour Studio', 4: 'Tue, 16 Feb 2027', 5: '1:05 PM (Jamaica time)', 6: 'BK-7A30C192'
    });
    const rescheduled = formatRefreshedVariables('client_rescheduled', { ...values, 4: '2027-02-16 at 00:30 (Jamaica time)', 5: '2027-02-17 at 12:05 (Jamaica time)' });
    assert.equal(rescheduled[4], 'Tue, 16 Feb 2027 at 12:30 AM (Jamaica time)');
    assert.equal(rescheduled[5], 'Wed, 17 Feb 2027 at 12:05 PM (Jamaica time)');
});
