const axios = require('axios');
const { connectionError, findSender, twilioErrorCode } = require('./whatsappConnection');
const drafts = require('../../frontend/src/pages/PlatformConsole/whatsappTemplateDrafts.json');

const CONTENT_URL = 'https://content.twilio.com/v1/Content';
const VERSION = 'v3';
const SENDER = '+16676604341';
const isContentSid = value => /^HX[a-f0-9]{32}$/i.test(value || '');
const readyStatuses = new Set(['active', 'overridden', 'rejected']);

function contentRequest(connection, method, url, data) {
    return axios({
        method, url, data, timeout: 12000, maxRedirects: 0,
        auth: { username: connection.sid, password: connection.token }
    });
}

async function listReleaseContent(connection) {
    const templates = new Map();
    let url = `${CONTENT_URL}?PageSize=100`;
    for (let pages = 0; url; pages++) {
        if (pages >= 100) throw new Error('Could not read the full Twilio template list.');
        const { data } = await contentRequest(connection, 'get', url);
        for (const record of data.contents) {
            if (record.account_sid === connection.sid && isContentSid(record.sid)) {
                if (!templates.has(record.friendly_name)) templates.set(record.friendly_name, []);
                templates.get(record.friendly_name).push(record);
            }
        }
        url = data.meta?.next_page_url;
        if (url && !url.startsWith(`${CONTENT_URL}?`)) throw new Error('Unexpected Twilio template page URL.');
    }
    return templates;
}

async function syncTemplate(connection, type, existing, record) {
    const { body, samples } = drafts[type];
    const name = `icss_${type}_${VERSION}`;
    let sid = existing?.sid || record?.sid;
    if (record && record.types?.['twilio/text']?.body !== body) {
        throw new Error(`The existing ${name} template has different content.`);
    }
    if (!sid) {
        const variables = Object.fromEntries(samples.map((sample, index) => [String(index + 1), sample]));
        const { data } = await contentRequest(connection, 'post', CONTENT_URL, {
            friendly_name: name, language: 'en', variables, types: { 'twilio/text': { body } }
        });
        if (!isContentSid(data.sid)) throw new Error('Twilio did not return a Content SID.');
        sid = data.sid;
    }

    // Keep the Content SID if approval cannot be checked or submitted yet.
    const approvalsUrl = `${CONTENT_URL}/${sid}/ApprovalRequests`;
    let approval;
    try {
        const { data } = await contentRequest(connection, 'get', approvalsUrl);
        approval = data.whatsapp;
    } catch (error) {
        // Twilio may have a Content resource before it has an approval request for it.
        if (error.response?.status !== 404) {
            return { sid, status: 'retrying', reason: `Approval lookup: ${connectionError(error)}` };
        }
    }
    if (approval?.status === 'approved' && approval.category?.toUpperCase() === 'UTILITY') {
        return { sid, status: 'active' };
    }
    if (['approved', 'rejected', 'paused', 'disabled'].includes(approval?.status)) {
        return { sid, status: 'rejected', reason: approval.rejection_reason || `WhatsApp status ${approval.status} (${approval.category || 'no category'})` };
    }
    if (approval?.status && approval.status !== 'unsubmitted') return { sid, status: 'in_review' };

    try {
        await contentRequest(connection, 'post', `${approvalsUrl}/whatsapp`, { name, category: 'UTILITY' });
    } catch (error) {
        if (twilioErrorCode(error) !== '92009') {
            return { sid, status: 'retrying', reason: `Approval submission: ${connectionError(error)}` };
        }
    }
    return { sid, status: 'in_review' };
}

async function refreshTemplates(connection, baseline, previous) {
    const pending = Object.keys(drafts).filter(type => !readyStatuses.has(previous[type]?.status));
    const automatic = pending.filter(type => connection.templates[type] === baseline[type] ||
        connection.templates[type] === previous[type]?.sid);
    const catalog = automatic.some(type => !previous[type]?.sid) ? await listReleaseContent(connection) : new Map();
    const updated = await Promise.all(automatic.map(async type => {
        const records = catalog.get(`icss_${type}_${VERSION}`) || [];
        const record = records.find(item => item.types?.['twilio/text']?.body === drafts[type].body) || records[0];
        try { return [type, await syncTemplate(connection, type, previous[type], record)]; }
        catch (error) { return [type, { status: 'retrying', reason: `Content template: ${connectionError(error)}` }]; }
    }));
    const overridden = pending.filter(type => !automatic.includes(type)).map(type => [type, { status: 'overridden' }]);
    return { ...previous, ...Object.fromEntries([...updated, ...overridden]) };
}

async function runTemplateRefresh(db, readConfig) {
    const lock = await db.query('SELECT pg_try_advisory_xact_lock(834992) AS acquired');
    if (!lock.rows[0].acquired) return null;

    const { rows } = await db.query('SELECT config FROM whatsapp_settings WHERE id=1');
    const stored = rows[0]?.config;
    if (stored?.from !== SENDER || !stored.token) return null;
    const connection = readConfig(stored);
    if (!connection.token) return null;
    const previous = stored.template_refresh?.version === VERSION ? stored.template_refresh : null;
    if (previous?.finished) return null;

    const sender = await findSender(connection);
    if (!['ONLINE', 'ONLINE:UPDATING'].includes(sender.status)) {
        throw new Error(`The Twilio WhatsApp sender is ${sender.status || 'unavailable'}.`);
    }
    const baseline = previous?.baseline || connection.templates;
    const entries = await refreshTemplates(connection, baseline, previous?.entries || {});
    const finished = Object.values(entries).every(entry => readyStatuses.has(entry.status));
    if (previous && Object.entries(entries).every(([type, entry]) => {
        const old = previous.entries[type];
        return old?.status === entry.status && old.sid === entry.sid && old.reason === entry.reason;
    })) return null;
    const approved = Object.fromEntries(Object.entries(entries)
        .filter(([, entry]) => entry.status === 'active')
        .map(([type, entry]) => [type, entry.sid]));
    const freshlyApproved = Object.fromEntries(Object.entries(approved)
        .filter(([type]) => previous?.entries?.[type]?.status !== 'active'));
    const result = await db.query(`UPDATE whatsapp_settings
        SET config=config || $1::jsonb, updated_at=NOW()
        WHERE id=1 AND config->>'sid'=$2 AND config->>'from'=$3 AND config->>'token'=$4
        AND COALESCE(config->'templates','null'::jsonb)=$5::jsonb`, [
        JSON.stringify({
            templates: { ...connection.templates, ...freshlyApproved },
            template_refresh: { version: VERSION, baseline, entries, finished }
        }), connection.sid, connection.from, stored.token, JSON.stringify(stored.templates ?? null)
    ]);
    if (!result.rowCount) return null;
    return Object.fromEntries(Object.entries(entries).map(([type, entry]) => [type, entry.status + (entry.reason ? ` (${entry.reason.slice(0, 150)})` : '')]));
}

const readableDate = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC'
});

function formatSchedule(value) {
    return value.replace(/\b\d{4}-\d{2}-\d{2}\b/g, date => {
        const iso = new Date(`${date}T00:00:00Z`);
        return Number.isNaN(iso.getTime()) ? date : readableDate.format(iso);
    }).replace(/\b([01]\d|2[0-3]):([0-5]\d)\b/g, (_, hour, minute) =>
        `${Number(hour) % 12 || 12}:${minute} ${Number(hour) >= 12 ? 'PM' : 'AM'}`);
}

function formatRefreshedVariables(type, vars) {
    const { scheduleFields, samples } = drafts[type];
    const values = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, String(value).replace(/\s+/g, ' ').trim()]));
    for (const key of scheduleFields) {
        if (values[key]) values[key] = formatSchedule(values[key]);
    }
    const reference = values[samples.length];
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(reference)) {
        values[samples.length] = `BK-${reference.slice(0, 8).toUpperCase()}`;
    }
    return values;
}

module.exports = { runTemplateRefresh, formatRefreshedVariables, VERSION };
